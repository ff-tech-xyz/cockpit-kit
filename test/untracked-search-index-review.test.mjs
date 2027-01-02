import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServeServer } from '../skill/scripts/serve.mjs';
import {
  refreshSearchIndex, searchIndexFingerprintPath, searchIndexStaleReason, writeSearchIndex,
} from '../skill/lib/search-index.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const shimDir = path.join(repoRoot, 'skill', 'lib', 'git-shim');
const lockScript = path.join(repoRoot, 'skill', 'scripts', 'lock.mjs');
const INDEX = '.cockpit/search-index.json';

function page(title) {
  return '<!doctype html><html><head><title>' + title + '</title></head><body><h1>' + title + '</h1><p>' + title + '</p></body></html>';
}

function makeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-search-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.cockpit'));
  fs.writeFileSync(path.join(root, '.cockpit', 'sources.toml'), '');
  fs.writeFileSync(path.join(root, 'index.html'), page('Home'));
  fs.writeFileSync(path.join(root, '.gitignore'), '/.cockpit/lock*\n.cockpit/search-index.json\n');
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeSearchIndex(root);
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, git, index: path.join(root, '.cockpit', 'search-index.json') };
}

function holdLock(root) {
  fs.writeFileSync(path.join(root, '.cockpit', 'lock'), JSON.stringify({
    version: 1, holder: 'someone', purpose: 'edit', pid: process.pid, pid_bound: false, host: os.hostname(),
    acquired_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600000).toISOString(), token: 'abc',
  }));
}

async function start(t, root, logs = []) {
  const server = createServeServer({ root, host: '127.0.0.1', port: 0, auth: false, write: false }, { token: 'x', log: (m) => logs.push(m) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  });
  const port = server.address().port;
  return (urlPath = '/' + INDEX, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('fingerprint records content hashes and detects a same-size edit with identical timestamps', async (t) => {
  const { root, index } = makeRepo(t);
  const file = path.join(root, 'index.html');
  const before = fs.statSync(file);
  const saved = JSON.parse(fs.readFileSync(searchIndexFingerprintPath(root), 'utf8'));
  assert.match(saved.inputs, /^[a-f0-9]{64}$/);
  assert.equal(saved.index, crypto.createHash('sha256').update(fs.readFileSync(index)).digest('hex'));
  assert.equal(searchIndexStaleReason(root), null);

  fs.writeFileSync(file, page('Away'));
  fs.utimesSync(file, before.atime, before.mtime);
  assert.equal(fs.statSync(file).size, before.size);
  assert.equal(searchIndexStaleReason(root), 'stale');

  const get = await start(t, root);
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).pages[0].title, 'Away');
  assert.equal(searchIndexStaleReason(root), null);
});

test('an edit immediately after a build is detected by lock run', (t) => {
  const { root, index } = makeRepo(t);
  for (let i = 0; i < 5; i += 1) {
    const title = 'Edit' + i;
    const code = 'require("fs").writeFileSync(' + JSON.stringify(path.join(root, 'index.html')) + ',' + JSON.stringify(page(title)) + ');';
    const result = spawnSync(process.execPath, [lockScript, 'run', '--holder', 'tester', '--root', root, '--', process.execPath, '-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(fs.readFileSync(index, 'utf8')).pages[0].title, title);
  }
});

test('fingerprint detects renamed pages and navigation changes, and ignored metadata is not committed', (t) => {
  const { root, git } = makeRepo(t);
  assert.equal(git('status', '--short').stdout.trim(), '');
  fs.renameSync(path.join(root, 'index.html'), path.join(root, 'renamed.html'));
  assert.equal(searchIndexStaleReason(root), 'stale');
  assert.equal(refreshSearchIndex(root).rebuilt, true);
  fs.writeFileSync(path.join(root, '.cockpit', 'nav.toml'), '');
  assert.equal(searchIndexStaleReason(root), 'stale');
  assert.equal(refreshSearchIndex(root).rebuilt, true);
});

test('external file symlinks do not affect the fingerprint or cause repeated rebuilds', (t) => {
  const { root } = makeRepo(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-search-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const target = path.join(outside, 'external.html');
  fs.writeFileSync(target, page('External'));
  fs.symlinkSync(target, path.join(root, 'external.html'));
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(target, future, future);
  assert.equal(searchIndexStaleReason(root), null);
  fs.writeFileSync(target, page('Changed external'));
  assert.equal(refreshSearchIndex(root).rebuilt, false);
});

test('missing or invalid index under a write lock is built in memory for a new server', async (t) => {
  const { root, index } = makeRepo(t);
  fs.rmSync(index);
  holdLock(root);
  const get = await start(t, root);
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).pages[0].title, 'Home');
  assert.match(res.headers['content-type'], /application\/json/);
  assert.equal(fs.existsSync(index), false);

  const head = await get('/' + INDEX, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength(res.body));

  fs.writeFileSync(index, '{ invalid');
  const invalid = await get();
  assert.equal(invalid.status, 200);
  assert.equal(JSON.parse(invalid.body).kind, 'cockpit-search-index');
  assert.equal(fs.readFileSync(index, 'utf8'), '{ invalid');
});

test('a server serves its last good index when the file disappears during a write lock', async (t) => {
  const { root, index } = makeRepo(t);
  const get = await start(t, root);
  const first = await get();
  assert.equal(first.status, 200);
  holdLock(root);
  fs.writeFileSync(path.join(root, 'index.html'), page('Unfinished'));
  fs.rmSync(index);
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.body, first.body);
  assert.equal(fs.existsSync(index), false);

  fs.rmSync(path.join(root, '.cockpit', 'lock'));
  const after = await get();
  assert.equal(JSON.parse(after.body).pages[0].title, 'Unfinished');
  assert.equal(fs.existsSync(index), true);
});

test('fallback responses still refuse a search index that points at private files', async (t) => {
  const { root, index } = makeRepo(t);
  const get = await start(t, root);
  assert.equal((await get()).status, 200);
  holdLock(root);
  fs.rmSync(index);
  fs.symlinkSync(path.join(root, '.cockpit', 'sources.toml'), index);
  assert.equal((await get()).status, 404);
  assert.equal((await get('/' + '.cockpit/.search-index-fingerprint.json')).status, 404);
});

test('embedded server rebuilds a missing index when it starts listening', async (t) => {
  const { root, index } = makeRepo(t);
  fs.rmSync(index);
  await start(t, root);
  assert.equal(fs.existsSync(index), true);
});

test('failed writes remove temporary files, log the error, and fall back to memory', async (t) => {
  const { root, index } = makeRepo(t);
  fs.rmSync(index);
  // A directory at the index path makes the atomic rename fail.
  fs.mkdirSync(index);
  assert.throws(() => writeSearchIndex(root));
  assert.deepEqual(fs.readdirSync(path.join(root, '.cockpit')).filter((name) => name.endsWith('.tmp')), []);

  const logs = [];
  const get = await start(t, root, logs);
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).pages[0].title, 'Home');
  assert.ok(logs.some((line) => line.includes('could not refresh')));
  assert.deepEqual(fs.readdirSync(path.join(root, '.cockpit')).filter((name) => name.endsWith('.tmp')), []);
});

test('serving uses the current index path after another process recreates it', async (t) => {
  const { root, index } = makeRepo(t);
  fs.rmSync(index);
  const get = await start(t, root);
  // Simulate the file being removed and recreated between requests.
  fs.rmSync(index);
  writeSearchIndex(root);
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.body, fs.readFileSync(index, 'utf8'));
});

test('manual lock release refreshes a missing index', (t) => {
  const { root, index } = makeRepo(t);
  const run = (...args) => spawnSync(process.execPath, [lockScript, ...args, '--root', root, '--holder', 'tester'], { encoding: 'utf8' });
  assert.equal(run('acquire').status, 0);
  fs.rmSync(index);
  const released = run('release');
  assert.equal(released.status, 0, released.stderr);
  assert.equal(fs.existsSync(index), true);
});

test('git wrapper stages dash-prefixed filenames after -- and drops only the exact index path', (t) => {
  const { root, git } = makeRepo(t);
  fs.writeFileSync(path.join(root, '-draft.html'), page('Draft'));
  fs.writeFileSync(path.join(root, '--'), page('Separator'));
  const result = spawnSync('git', ['-C', root, 'add', '--', '-draft.html', '--', INDEX], {
    encoding: 'utf8', env: { ...process.env, PATH: shimDir + path.delimiter + process.env.PATH },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(git('diff', '--cached', '--name-only').stdout.trim().split('\n').sort(), ['--', '-draft.html']);
});

test('git wrapper keeps pathspec magic arguments unchanged', (t) => {
  const { root, git } = makeRepo(t);
  const env = { ...process.env, PATH: shimDir + path.delimiter + process.env.PATH };
  fs.writeFileSync(path.join(root, 'index.html'), page('Changed'));
  const result = spawnSync('git', ['-C', root, 'add', '--', ':(literal)index.html', ':(exclude).cockpit/search-index.json', INDEX], { encoding: 'utf8', env });
  const directBefore = git('diff', '--cached', '--name-only').stdout.trim();
  git('reset', '-q');
  const direct = git('add', '--', ':(literal)index.html', ':(exclude).cockpit/search-index.json');
  assert.equal(result.status, direct.status, result.stderr);
  assert.equal(directBefore, git('diff', '--cached', '--name-only').stdout.trim());
});

// Record the exact arguments forwarded by the wrapper, without running git add.
function recorder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-git-recorder-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const output = path.join(dir, 'args.json');
  const script = [
    '#!' + process.execPath,
    'const fs = require("fs");',
    'const { spawnSync } = require("child_process");',
    'const args = process.argv.slice(2);',
    'if (args[0] === "rev-parse" || args[0] === "check-ignore" || args[0] === "ls-files") {',
    '  const r = spawnSync(' + JSON.stringify(real) + ', args, { stdio: "inherit" });',
    '  process.exit(r.status ?? 1);',
    '}',
    'fs.writeFileSync(' + JSON.stringify(output) + ', JSON.stringify(args));',
    'process.exit(23);',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'git'), script, { mode: 0o755 });
  return (cwd, args, extra = {}) => {
    fs.rmSync(output, { force: true });
    const result = spawnSync(path.join(shimDir, 'git'), args, {
      cwd, encoding: 'utf8',
      env: { ...process.env, PATH: [shimDir, dir, process.env.PATH].join(path.delimiter), ...extra },
    });
    const forwarded = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : null;
    return { status: result.status, forwarded, stderr: result.stderr };
  };
}

test('git wrapper forwards everything it cannot parse confidently', (t) => {
  const { root } = makeRepo(t);
  const run = recorder(t);
  const cases = [
    ['add', '-A', INDEX],
    ['add', '--all', '--', INDEX],
    ['add', '-u', INDEX],
    ['add', '-f', INDEX],
    ['add', '-vf', '--', '-draft.html', INDEX],
    ['add', '--force', INDEX],
    ['add', '--unknown-option', INDEX],
    ['add', '--chmod', '+x', INDEX],
    ['add', '--pathspec-from-file', '-', INDEX],
    ['add', '-draft.html', '--', INDEX],
    ['--git-dir=' + path.join(root, '.git'), '--work-tree=' + root, 'add', '--', INDEX],
    ['--git-dir', path.join(root, '.git'), 'add', '--', INDEX],
    ['--work-tree=' + root, 'add', '--', INDEX],
    ['--namespace=x', 'add', '--', INDEX],
    ['--literal-pathspecs', 'add', '--', INDEX],
    ['-c', 'core.worktree=' + root, 'add', '--', INDEX],
    ['-C'],
    ['add', '--', ':(literal)' + INDEX],
    ['add', '--', ':(top)' + INDEX],
    ['add', '--', './' + INDEX],
    ['add', '--', path.join(root, INDEX)],
    ['add', '-A'],
    ['status', '--short'],
  ];
  for (const args of cases) {
    const result = run(root, args);
    assert.deepEqual(result.forwarded, args, JSON.stringify(args) + ' ' + result.stderr);
    assert.equal(result.status, 23);
  }
  const envArgs = ['add', '--', INDEX];
  const withEnv = run(root, envArgs, { GIT_LITERAL_PATHSPECS: '1' });
  assert.deepEqual(withEnv.forwarded, envArgs);

  fs.mkdirSync(path.join(root, 'sub'));
  const subArgs = ['add', '--', INDEX];
  assert.deepEqual(run(path.join(root, 'sub'), subArgs).forwarded, subArgs);
});

test('git wrapper removes only exact index arguments and preserves all other paths', (t) => {
  const { root } = makeRepo(t);
  const run = recorder(t);
  const result = run(root, ['add', 'index.html', INDEX, '--', '-f', '-A', ':(glob)*.html', '--', INDEX, INDEX + '.bak']);
  assert.equal(result.status, 23);
  assert.deepEqual(result.forwarded, ['add', 'index.html', '--', '-f', '-A', ':(glob)*.html', '--', INDEX + '.bak']);
});

test('git -A adds other files without adding the ignored index', (t) => {
  const { root, git } = makeRepo(t);
  fs.writeFileSync(path.join(root, 'new.html'), page('New'));
  const env = { ...process.env, PATH: shimDir + path.delimiter + process.env.PATH };
  const result = spawnSync('git', ['-C', root, 'add', '-A'], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('diff', '--cached', '--name-only').stdout.trim(), 'new.html');

  const explicit = spawnSync('git', ['-C', root, 'add', '-A', INDEX], { encoding: 'utf8', env });
  assert.equal(explicit.status, 1);
  assert.equal(git('ls-files', INDEX).stdout.trim(), '');
});
