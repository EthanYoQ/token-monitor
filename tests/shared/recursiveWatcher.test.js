'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createRecursiveWatcher, recursiveWatchSupported } = require('../../src/shared/recursiveWatcher');

const skip = recursiveWatchSupported() ? false : 'the recursive backend is used on Windows only';
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function until(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await wait(25);
  }
  return check();
}

function watched(root, options = {}) {
  const events = [];
  const watcher = createRecursiveWatcher([root], { stabilityThreshold: 100, pollInterval: 25, rootRetryMs: 100, ...options });
  watcher.on('all', (event, filePath) => events.push([event, path.relative(root, filePath)]));
  const ready = new Promise((resolve) => watcher.once('ready', resolve));
  return { events, watcher, ready };
}

test('files report add, change and unlink once each write has settled', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  fs.mkdirSync(path.join(root, 'nested'));
  const { events, watcher, ready } = watched(root);
  try {
    await ready;
    const file = path.join(root, 'nested', 'a.jsonl');
    fs.writeFileSync(file, 'one');
    assert.ok(await until(() => events.some(([e, p]) => e === 'add' && p === path.join('nested', 'a.jsonl'))), 'add');

    events.length = 0;
    fs.appendFileSync(file, 'two');
    fs.appendFileSync(file, 'three');
    assert.ok(await until(() => events.some(([e]) => e === 'change')), 'change');
    await wait(200);
    assert.equal(events.filter(([e]) => e === 'change').length, 1, 'a burst of writes reports one change');
    assert.ok(!events.some(([, p]) => p === 'nested'), 'the parent directory changing is not reported');

    events.length = 0;
    fs.rmSync(file);
    assert.ok(await until(() => events.some(([e, p]) => e === 'unlink' && p === path.join('nested', 'a.jsonl'))), 'unlink');
  } finally {
    await watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a new directory reports addDir, and ignored paths report nothing', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const { events, watcher, ready } = watched(root, { ignored: (p) => p.includes('skip-me') });
  try {
    await ready;
    fs.mkdirSync(path.join(root, 'fresh'));
    assert.ok(await until(() => events.some(([e, p]) => e === 'addDir' && p === 'fresh')), 'addDir');
    fs.mkdirSync(path.join(root, 'skip-me'));
    fs.writeFileSync(path.join(root, 'skip-me', 'x.jsonl'), 'x');
    fs.writeFileSync(path.join(root, 'fresh', 'kept.jsonl'), 'x');
    assert.ok(await until(() => events.some(([, p]) => p.endsWith('kept.jsonl'))), 'watched file reported');
    assert.ok(!events.some(([, p]) => p.includes('skip-me')), 'ignored paths never reported');
  } finally {
    await watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a root that does not exist yet is watched once it appears', { skip }, async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(parent, 'later');
  const { events, watcher, ready } = watched(root);
  try {
    await ready;
    fs.mkdirSync(root);
    assert.ok(await until(() => events.some(([e, p]) => e === 'addDir' && p === '')), 'the root appearing is reported');
    fs.writeFileSync(path.join(root, 'b.jsonl'), 'x');
    assert.ok(await until(() => events.some(([e, p]) => e === 'add' && p === 'b.jsonl')), 'events under the late root');
  } finally {
    await watcher.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('a closed watcher reports nothing more', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const { events, watcher, ready } = watched(root);
  try {
    await ready;
    fs.writeFileSync(path.join(root, 'pending.jsonl'), 'x');
    await watcher.close();
    fs.writeFileSync(path.join(root, 'after.jsonl'), 'x');
    await wait(300);
    assert.deepEqual(events, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an event the OS reports without a name is a change of its root', { skip }, async () => {
  let emit = null;
  const fakeWatch = (_root, _options, listener) => {
    emit = listener;
    const handle = new (require('node:events').EventEmitter)();
    handle.close = () => {};
    return handle;
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const { events, watcher, ready } = watched(root, { watch: fakeWatch });
  try {
    await ready;
    emit('change', null);
    assert.deepEqual(events, [['change', '']]);
  } finally {
    await watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a root that fails to watch reports an error to the attached handler, and close releases the others', { timeout: 5000 }, async () => {
  const closedRoots = [];
  const fakeWatch = (root) => {
    if (root.endsWith('b')) throw Object.assign(new Error('watch failed'), { code: 'EPERM' });
    const handle = new (require('node:events').EventEmitter)();
    handle.close = () => { closedRoots.push(root); };
    return handle;
  };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  try {
    const watcher = createRecursiveWatcher([a, b], { watch: fakeWatch, rootRetryMs: 60000 });
    const failed = new Promise((resolve) => watcher.on('error', async (error) => {
      await watcher.close();
      resolve(error);
    }));
    assert.equal((await failed).code, 'EPERM');
    assert.deepEqual(closedRoots, [a]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a file behind a junction inside the tree is reported under the junction path', { skip }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(base, 'root');
  const target = path.join(base, 'elsewhere');
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(root, 'projects', 'linked'), 'junction');
  const { events, watcher, ready } = watched(root);
  try {
    await ready;
    await wait(200);
    fs.writeFileSync(path.join(target, 'usage.jsonl'), 'x');
    const reported = path.join('projects', 'linked', 'usage.jsonl');
    assert.ok(await until(() => events.some(([e, p]) => e === 'add' && p === reported)), 'existing junction');

    const later = path.join(base, 'later');
    fs.mkdirSync(later);
    fs.symlinkSync(later, path.join(root, 'late-link'), 'junction');
    assert.ok(await until(() => events.some(([e, p]) => e === 'addDir' && p === 'late-link')), 'new junction appears');
    await wait(200);
    fs.writeFileSync(path.join(later, 'b.jsonl'), 'y');
    assert.ok(await until(() => events.some(([e, p]) => e === 'add' && p === path.join('late-link', 'b.jsonl'))), 'junction created after start');
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a deleted root that reports renames instead of an error is closed and re-armed when it returns', async () => {
  const handles = [];
  const fakeWatch = (_root, _options, listener) => {
    const handle = new (require('node:events').EventEmitter)();
    handle.closed = false;
    handle.close = () => { handle.closed = true; };
    handle.emitRaw = listener;
    handles.push(handle);
    return handle;
  };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const { events, watcher, ready } = watched(root, { watch: fakeWatch, rootRetryMs: 50 });
  try {
    await ready;
    fs.rmSync(root, { recursive: true });
    for (let i = 0; i < 1000; i += 1) handles[0].emitRaw('rename', root);
    assert.equal(handles[0].closed, true, 'the dead handle is closed');
    assert.deepEqual(events, [['unlinkDir', '']], 'the loss is reported once, not per event');

    fs.mkdirSync(root);
    assert.ok(await until(() => handles.length === 2), 're-armed once the root exists again');
    assert.deepEqual(events.at(-1), ['addDir', '']);
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('two junctions to one directory are both watched, and a junction back to an ancestor is not followed', { skip }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(base, 'root');
  const shared = path.join(base, 'shared');
  fs.mkdirSync(root);
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, path.join(root, 'first'), 'junction');
  fs.symlinkSync(shared, path.join(root, 'second'), 'junction');
  fs.symlinkSync(root, path.join(root, 'loop'), 'junction');
  const { events, watcher, ready } = watched(root);
  try {
    await ready;
    await wait(300);
    fs.rmSync(path.join(root, 'first'));
    await wait(200);
    events.length = 0;
    fs.writeFileSync(path.join(shared, 'usage.jsonl'), 'x');
    assert.ok(await until(() => events.some(([e, p]) => e === 'add' && p === path.join('second', 'usage.jsonl'))), 'the surviving alias still reports');
    assert.ok(!events.some(([, p]) => p.startsWith(path.join('loop', 'loop'))), 'the loop is not followed into itself');
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a junction that fails to watch reports the error to the attached handler', { skip, timeout: 5000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(base, 'target'));
  fs.symlinkSync(path.join(base, 'target'), path.join(root, 'linked'), 'junction');
  const fakeWatch = (watchPath, _options, _listener) => {
    if (watchPath.endsWith('linked')) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    const handle = new (require('node:events').EventEmitter)();
    handle.close = () => {};
    return handle;
  };
  const watcher = createRecursiveWatcher([root], { watch: fakeWatch });
  try {
    const error = await new Promise((resolve) => watcher.on('error', resolve));
    assert.equal(error.code, 'EMFILE');
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a directory kept only by a stat check is reported when it is moved away, dots in its name or not', { skip }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(base, 'projects');
  for (const name of ['workspace', 'project.v1']) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'session.jsonl'), 'x');
  }
  const keepsDirectoriesAndJsonl = (p, stats) => {
    if (p.endsWith('.jsonl')) return false;
    try { return !(stats || fs.statSync(p)).isDirectory(); } catch (_) { return true; }
  };
  const { events, watcher, ready } = watched(root, { ignored: keepsDirectoriesAndJsonl });
  try {
    await ready;
    fs.renameSync(path.join(root, 'workspace'), path.join(base, 'moved-out'));
    fs.renameSync(path.join(root, 'project.v1'), path.join(base, 'moved-out.v1'));
    assert.ok(await until(() => events.some(([e, p]) => e === 'unlinkDir' && p === 'workspace')), 'removal reported');
    assert.ok(await until(() => events.some(([e, p]) => e === 'unlinkDir' && p === 'project.v1')), 'dotted removal reported');
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a junction whose target is deleted and recreated is watched again', { skip }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const root = path.join(base, 'root');
  const target = path.join(base, 'elsewhere');
  fs.mkdirSync(root);
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(root, 'linked'), 'junction');
  const { events, watcher, ready } = watched(root);
  try {
    await ready;
    await wait(200);
    fs.rmSync(target, { recursive: true, force: true });
    await wait(300);
    fs.mkdirSync(target);
    assert.ok(await until(() => events.some(([e, p]) => e === 'addDir' && p === 'linked')), 'target return reported');
    await wait(200);
    fs.writeFileSync(path.join(target, 'usage.jsonl'), 'x');
    assert.ok(await until(() => events.some(([e, p]) => e === 'add' && p === path.join('linked', 'usage.jsonl'))), 'files in the returned target');
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('an error on a live handle reaches the error handler, so the host can fall back to polling', async () => {
  const handles = [];
  const fakeWatch = () => {
    const handle = new (require('node:events').EventEmitter)();
    handle.close = () => {};
    handles.push(handle);
    return handle;
  };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rw-'));
  const { watcher, ready } = watched(base, { watch: fakeWatch });
  const errors = [];
  watcher.on('error', (error) => errors.push(error.code));
  try {
    await ready;
    handles[0].emit('error', Object.assign(new Error('no space'), { code: 'ENOSPC' }));
    assert.deepEqual(errors, ['ENOSPC']);
  } finally {
    await watcher.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
