// Shared search-index generation and freshness checks.
// Used by scripts/search-index.mjs, scripts/serve.mjs and scripts/lock.mjs.
// The index is derived data: knowledge repos may leave
// .cockpit/search-index.json untracked and gitignored.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildSearchIndex, discoverHtmlPages, extractIndexPage, renderedAtForHtml, rootRelative } from './contract.mjs';
import { expectedCurrentIndex, pageSection, readNavManifest } from './nav.mjs';
import { isMovedStub } from './site-checks.mjs';
import { lockStatus } from './lock.mjs';

export const SEARCH_INDEX_RELATIVE = '.cockpit/search-index.json';
const FINGERPRINT_FILE = '.search-index-fingerprint.json';

// Section label for search results: the nav label of the page's top-level folder,
// a title-cased folder name for sections outside the nav, or "" for root pages.
function sectionLabel(nav, pagePath) {
  const index = expectedCurrentIndex(nav.items, pagePath);
  if (index >= 0) return nav.items[index].label;
  if (!pagePath.includes('/')) return '';
  return pageSection(pagePath).replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function createFingerprint() {
  const hash = crypto.createHash('sha256');
  return {
    add(kind, name, data) {
      hash.update(`${JSON.stringify([kind, name, data === null ? null : data.length])}\n`);
      if (data !== null) hash.update(data);
    },
    digest() { return hash.digest('hex'); },
  };
}

function addNav(fingerprint, root) {
  const file = path.join(root, '.cockpit', 'nav.toml');
  let data = null;
  try {
    data = fs.readFileSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fingerprint.add('nav', '.cockpit/nav.toml', data);
}

// Hash the exact discovery scope, file names and contents. Unlike comparing
// timestamps, this detects edits that share a timestamp with the last build.
export function searchIndexFingerprint(root) {
  const fingerprint = createFingerprint();
  addNav(fingerprint, root);
  const resolvedRoot = fs.realpathSync.native(path.resolve(root));
  for (const file of discoverHtmlPages(root)) {
    const name = path.relative(resolvedRoot, file).split(path.sep).join('/');
    fingerprint.add('page', name, fs.readFileSync(file));
  }
  return fingerprint.digest();
}

function buildWithFingerprint(root) {
  const fingerprint = createFingerprint();
  addNav(fingerprint, root);
  const nav = readNavManifest(root);
  const pages = [];
  const resolvedRoot = fs.realpathSync.native(path.resolve(root));
  for (const file of discoverHtmlPages(root)) {
    const data = fs.readFileSync(file);
    const name = path.relative(resolvedRoot, file).split(path.sep).join('/');
    fingerprint.add('page', name, data);
    const pagePath = rootRelative(root, file);
    const html = data.toString('utf8');
    if (isMovedStub(html)) continue; // moved stubs keep old links working but stay out of search
    pages.push({ renderedAt: renderedAtForHtml(html), record: extractIndexPage({ pagePath, html, section: nav.present ? sectionLabel(nav, pagePath) : undefined }) });
  }
  return { index: buildSearchIndex(pages), fingerprint: fingerprint.digest() };
}

export function generateSearchIndex(root) {
  return buildWithFingerprint(root).index;
}

export function serializeSearchIndex(index) {
  return `${JSON.stringify(index, null, 2)}\n`;
}

export function searchIndexPath(root) {
  return path.join(root, '.cockpit', 'search-index.json');
}

export function searchIndexFingerprintPath(root) {
  return path.join(root, '.cockpit', FINGERPRINT_FILE);
}

function atomicWrite(target, data) {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.search-index.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temp, data, 'utf8');
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* preserve the original error */ }
    throw error;
  }
}

// Keep the sidecar out of commits even in existing knowledge repos whose
// .gitignore predates it. Local excludes do not change the tracked files.
function excludeSidecarLocally(root) {
  const dir = path.join(root, '.cockpit');
  const ignored = spawnSync('git', ['-C', dir, 'check-ignore', '-q', '--no-index', '--', FINGERPRINT_FILE], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (ignored.status !== 1) return;
  const located = spawnSync('git', ['-C', dir, 'rev-parse', '--git-path', 'info/exclude', '--show-prefix'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (located.status !== 0) return;
  const lines = located.stdout.split('\n');
  const exclude = path.resolve(dir, lines[0]);
  const prefix = lines[1] ?? '';
  // Escape glob characters in the repository-relative directory.
  const literal = (prefix + FINGERPRINT_FILE).replace(/[\\*?\[\]]/g, '\\$&');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  let existing = '';
  try { existing = fs.readFileSync(exclude, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.appendFileSync(exclude, `${existing && !existing.endsWith('\n') ? '\n' : ''}/${literal}\n`);
}

export function writeSearchIndex(root) {
  const { index, fingerprint } = buildWithFingerprint(root);
  const dir = path.join(root, '.cockpit');
  fs.mkdirSync(dir, { recursive: true });
  const target = searchIndexPath(root);
  const sidecar = searchIndexFingerprintPath(root);
  excludeSidecarLocally(root);
  const data = serializeSearchIndex(index);
  atomicWrite(target, data);
  atomicWrite(sidecar, `${JSON.stringify({ version: 1, inputs: fingerprint, index: sha256(data) })}\n`);
  return { target, pageCount: index.page_count };
}

export function parseSearchIndex(data) {
  try {
    const index = JSON.parse(data.toString());
    if (index && typeof index === 'object' && !Array.isArray(index) && index.kind === 'cockpit-search-index') return index;
  } catch { /* invalid */ }
  return null;
}

/**
 * Why the on-disk index needs a rebuild, or null when its recorded content
 * fingerprint matches the current pages and navigation manifest.
 */
export function searchIndexStaleReason(root) {
  const target = searchIndexPath(root);
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return 'missing';
  let data;
  try {
    data = fs.readFileSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
  if (!parseSearchIndex(data)) return 'invalid';
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(searchIndexFingerprintPath(root), 'utf8'));
  } catch {
    return 'stale';
  }
  if (!saved || saved.version !== 1 || saved.index !== sha256(data)) return 'stale';
  return saved.inputs === searchIndexFingerprint(root) ? null : 'stale';
}

function otherHolderLive(root) {
  try {
    const status = lockStatus(root);
    return Boolean(status.locked && !status.stale);
  } catch {
    return false;
  }
}

/**
 * Rebuild the index when it is missing, invalid, or its inputs changed.
 * Skips the rebuild while another agent holds a live write lock, so a reader
 * never writes an index of a half-finished edit; serve.mjs still provides a
 * response from the existing index or from memory.
 * Never throws: returns { rebuilt, reason, error? }.
 */
export function refreshSearchIndex(root, { respectLock = true } = {}) {
  let reason;
  try {
    reason = searchIndexStaleReason(root);
  } catch (error) {
    return { rebuilt: false, reason: 'error', error };
  }
  if (!reason) return { rebuilt: false, reason: null };
  if (respectLock && otherHolderLive(root)) return { rebuilt: false, reason, skipped: 'locked' };
  try {
    writeSearchIndex(root);
    return { rebuilt: true, reason };
  } catch (error) {
    return { rebuilt: false, reason, error };
  }
}
