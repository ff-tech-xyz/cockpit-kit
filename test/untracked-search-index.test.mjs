import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServeServer } from '../skill/scripts/serve.mjs';
import { refreshSearchIndex, searchIndexStaleReason } from '../skill/lib/search-index.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const lockScript = path.join(repoRoot, 'skill', 'scripts', 'lock.mjs');
const indexScript = path.join(repoRoot, 'skill', 'scripts', 'search-index.mjs');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function page(title, renderedAt = '2026-01-01T00:00:00Z') {
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title>'
    + '<meta name="cockpit:rendered-at" content="' + renderedAt + '"></head><body><h1>' + title + '</h1><p>' + title + ' body</p></body></html>\n';
}

// A git knowledge repo whose search index is generated, untracked and ignored.
function makeRepo({ ignore = true, track = false } = {}) {
  const root = tempDir('cockpit-untracked-index-');
  fs.mkdirSync(path.join(root, '.cockpit'));
  fs.writeFileSync(path.join(root, '.cockpit', 'sources.toml'), '');
  fs.writeFileSync(path.join(root, 'index.html'), page('Home'));
  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(path.join(root, 'notes', 'one.html'), page('One'));
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const generated = spawnSync(process.execPath, [indexScript, '--root', root], { encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  if (ignore) fs.writeFileSync(path.join(root, '.gitignore'), '/.cockpit/lock*\n.cockpit/search-index.json\n');
  git('add', '-A');
  if (track) git('add', '-f', '.cockpit/search-index.json');
  git('commit', '-q', '-m', 'init');
  // Repo setup (ignore file, commits) can bump directory mtimes after the
  // index was written; start each test from an index newer than its inputs.
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(indexFile(root), future, future);
  return { root, git };
}

function indexFile(root) {
  return path.join(root, '.cockpit', 'search-index.json');
}

function readIndex(root) {
  return JSON.parse(fs.readFileSync(indexFile(root), 'utf8'));
}

function setOld(file, secondsAgo = 60) {
  const t = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, t, t);
}

async function withServer(root, fn) {
  const server = createServeServer({ root, host: '127.0.0.1', port: 0, auth: false, write: false }, { token: 'x' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    await fn((urlPath) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    }));
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
}

test('serve rebuilds a missing search index on request', async () => {
  const { root } = makeRepo();
  fs.rmSync(indexFile(root));
  await withServer(root, async (get) => {
    const res = await get('/.cockpit/search-index.json');
    assert.equal(res.status, 200);
    const index = JSON.parse(res.body);
    assert.equal(index.kind, 'cockpit-search-index');
    assert.deepEqual(index.pages.map((p) => p.path).sort(), ['index.html', 'notes/one.html']);
  });
  assert.ok(fs.existsSync(indexFile(root)));
});

test('serve rebuilds a stale search index after a page changes', async () => {
  const { root } = makeRepo();
  setOld(indexFile(root));
  fs.writeFileSync(path.join(root, 'notes', 'two.html'), page('Two'));
  await withServer(root, async (get) => {
    const res = await get('/.cockpit/search-index.json');
    assert.equal(res.status, 200);
    assert.ok(JSON.parse(res.body).pages.some((p) => p.path === 'notes/two.html'));
  });
});

test('serve rebuilds the index after a page is deleted', async () => {
  const { root } = makeRepo();
  setOld(indexFile(root), 60);
  fs.rmSync(path.join(root, 'notes', 'one.html'));
  assert.equal(searchIndexStaleReason(root), 'stale');
  await withServer(root, async (get) => {
    const res = await get('/.cockpit/search-index.json');
    assert.equal(res.status, 200);
    assert.ok(!JSON.parse(res.body).pages.some((p) => p.path === 'notes/one.html'));
  });
});

test('serve leaves a current search index untouched', async () => {
  const { root } = makeRepo();
  const before = fs.statSync(indexFile(root)).mtimeMs;
  const body = fs.readFileSync(indexFile(root), 'utf8');
  assert.equal(searchIndexStaleReason(root), null);
  await withServer(root, async (get) => {
    const res = await get('/.cockpit/search-index.json');
    assert.equal(res.status, 200);
    assert.equal(res.body, body);
  });
  assert.equal(fs.statSync(indexFile(root)).mtimeMs, before);
});

test('serve does not rebuild while another agent holds a live write lock', async () => {
  const { root } = makeRepo();
  fs.rmSync(indexFile(root));
  fs.writeFileSync(path.join(root, '.cockpit', 'lock'), JSON.stringify({
    version: 1, holder: 'someone', purpose: 'edit', pid: process.pid, pid_bound: false, host: os.hostname(),
    acquired_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600000).toISOString(), token: 'abc',
  }));
  const result = refreshSearchIndex(root);
  assert.equal(result.rebuilt, false);
  assert.equal(result.skipped, 'locked');
  assert.ok(!fs.existsSync(indexFile(root)));
});

test('serve still refuses other .cockpit paths', async () => {
  const { root } = makeRepo();
  await withServer(root, async (get) => {
    assert.equal((await get('/.cockpit/sources.toml')).status, 404);
    assert.equal((await get('/.cockpit/')).status, 404);
  });
});

function lockedLegacyAdd(root, files) {
  const cmd = 'git -C "$1" add -- ' + files + ' .cockpit/search-index.json && git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -q -m legacy';
  return spawnSync(process.execPath, [lockScript, 'run', '--holder', 'tester', '--root', root, '--', 'sh', '-c', cmd, 'sh', root], { encoding: 'utf8' });
}

test('lock run lets an older command that stages the ignored, untracked index succeed without committing it', () => {
  const { root, git } = makeRepo();
  fs.writeFileSync(path.join(root, 'notes', 'one.html'), page('One edited'));
  fs.appendFileSync(indexFile(root), '\n');
  const result = lockedLegacyAdd(root, 'notes/one.html');
  assert.equal(result.status, 0, result.stderr);
  const committed = git('show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n');
  assert.deepEqual(committed, ['notes/one.html']);
  assert.equal(git('ls-files', '.cockpit/search-index.json').stdout.trim(), '');
});

test('lock run succeeds when an older command stages only the ignored, untracked index', () => {
  const { root, git } = makeRepo();
  const before = git('rev-parse', 'HEAD').stdout;
  const cmd = 'git -C "$1" add .cockpit/search-index.json';
  const result = spawnSync(process.execPath, [lockScript, 'run', '--holder', 'tester', '--root', root, '--', 'sh', '-c', cmd, 'sh', root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('diff', '--cached', '--name-only').stdout.trim(), '');
  assert.equal(git('rev-parse', 'HEAD').stdout, before);
});

test('outside lock run, git add of the ignored untracked index still fails as git does', () => {
  const { root, git } = makeRepo();
  const result = git('add', '--', 'index.html', '.cockpit/search-index.json');
  assert.equal(result.status, 1);
});

test('lock run still stages the index while the repo tracks it', () => {
  const { root, git } = makeRepo({ track: true });
  fs.writeFileSync(path.join(root, 'index.html'), page('Changed'));
  const result = lockedLegacyAdd(root, 'index.html');
  assert.equal(result.status, 0, result.stderr);
  const committed = git('show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n').filter(Boolean);
  assert.ok(committed.includes('.cockpit/search-index.json'));
});

test('lock run refreshes a missing or stale index before and after the command', () => {
  const { root } = makeRepo();
  fs.rmSync(indexFile(root));
  const result = spawnSync(process.execPath, [lockScript, 'run', '--holder', 'tester', '--root', root, '--', 'sh', '-c', 'test -f .cockpit/search-index.json && rm notes/one.html'], { encoding: 'utf8', cwd: root });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(indexFile(root)));
  assert.ok(!readIndex(root).pages.some((p) => p.path === 'notes/one.html'));
});

test('the git shim passes other git commands through unchanged', () => {
  const { root } = makeRepo();
  const shimDir = path.join(repoRoot, 'skill', 'lib', 'git-shim');
  const env = { ...process.env, PATH: shimDir + path.delimiter + process.env.PATH };
  const viaShim = spawnSync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', env });
  const direct = spawnSync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
  assert.equal(viaShim.status, 0);
  assert.equal(viaShim.stdout, direct.stdout);
  const forced = spawnSync('git', ['-C', root, 'add', '-f', '.cockpit/search-index.json'], { encoding: 'utf8', env });
  assert.equal(forced.status, 0, forced.stderr);
  const staged = spawnSync('git', ['-C', root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
  assert.equal(staged.stdout.trim(), '.cockpit/search-index.json');
});
