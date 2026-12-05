'use strict';

// The Windows watch backend. chokidar opens one fs.watch handle per watched file
// and directory and keeps a stat entry for each: on a real home directory that
// was 19,460 handles and about 165 MB of the watcher thread's process for 27
// roots, against 27 handles and about 15 MB for one recursive fs.watch per root
// (ReadDirectoryChangesW). The collector reads only the event name and the path,
// so this reproduces the part of chokidar's contract it depends on:
//
// - `ignored` is applied to every path, so an ignored file never schedules a
//   scan (the OS still reports it, which chokidar's per-directory watch did not);
// - a file event is held until its size and mtime have stayed put for
//   `stabilityThreshold` ms, as `awaitWriteFinish` does, then reported as `add`,
//   `change` or `unlink`; a directory reports `addDir`/`unlinkDir`, and a
//   directory's own `change` (its timestamp moving because a child changed) is
//   not reported, as chokidar does not report it;
// - an event without a file name (the OS dropped the detail) is reported as a
//   `change` of the root, which the collector attributes to that root's clients;
// - a root that does not exist yet, or disappears, is retried until it exists,
//   and reported as `addDir` when it appears;
// - a directory symlink or junction inside a watched tree is followed, as
//   chokidar follows links, and its files are reported under the link's path.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// What a removed path is checked as: a rule that keeps directories by stat
// cannot stat one that is already gone, so it is asked about a directory.
const REMOVED_DIRECTORY = Object.freeze({ isDirectory: () => true });

function recursiveWatchSupported(platform = process.platform) {
  return platform === 'win32';
}

function createRecursiveWatcher(dirs, options = {}) {
  const ignored = typeof options.ignored === 'function' ? options.ignored : () => false;
  const stabilityThreshold = options.stabilityThreshold ?? 500;
  const pollInterval = options.pollInterval ?? 200;
  const rootRetryMs = options.rootRetryMs ?? 2000;
  const watchImpl = options.watch || fs.watch;
  const emitter = new EventEmitter();
  const roots = [...new Set((dirs || []).map((dir) => path.resolve(dir)))];
  const watchers = new Map();
  const retries = new Map();
  const settling = new Map();
  // Link path -> resolved target, for the directory links watched on their own.
  const links = new Map();
  let closed = false;

  function report(event, filePath) {
    if (!closed) emitter.emit('all', event, filePath);
  }

  function statOf(filePath) {
    try { return fs.statSync(filePath); } catch (_) { return null; }
  }

  // Polls until the file has held still for the threshold, like chokidar's
  // awaitWriteFinish, then reports it once with the kind of change seen.
  function settle(filePath, created) {
    const existing = settling.get(filePath);
    if (existing) {
      existing.created = existing.created || created;
      return;
    }
    const entry = { created, signature: null, stableSince: 0, timer: null };
    settling.set(filePath, entry);
    const poll = () => {
      if (closed) return;
      const stat = statOf(filePath);
      if (!stat) {
        settling.delete(filePath);
        report('unlink', filePath);
        return;
      }
      if (stat.isDirectory()) {
        settling.delete(filePath);
        if (entry.created) report('addDir', filePath);
        return;
      }
      const signature = `${stat.size}:${stat.mtimeMs}`;
      const now = Date.now();
      if (signature !== entry.signature) {
        entry.signature = signature;
        entry.stableSince = now;
      } else if (now - entry.stableSince >= stabilityThreshold) {
        settling.delete(filePath);
        report(entry.created ? 'add' : 'change', filePath);
        return;
      }
      entry.timer = setTimeout(poll, pollInterval);
    };
    poll();
  }

  function onRawEvent(root, eventType, fileName) {
    if (closed) return;
    if (fileName === null || fileName === undefined || fileName === '') {
      report('change', root);
      return;
    }
    // Windows names the watched directory itself by its absolute (\\?\) path
    // once it is deleted or moved, and repeats that until the handle closes.
    if (path.isAbsolute(String(fileName))) {
      if (eventType === 'rename') lose(root);
      return;
    }
    const filePath = path.join(root, String(fileName));
    if (ignored(filePath)) {
      // This watch, unlike chokidar, never knew the files in a directory, so a
      // removed path the rules would keep as a directory is reported as one.
      if (eventType === 'rename' && !statOf(filePath) && !ignored(filePath, REMOVED_DIRECTORY)) {
        unwatchLinksAt(filePath);
        report('unlinkDir', filePath);
      }
      return;
    }
    // A rename is how the OS reports a path appearing or disappearing; a
    // directory that already existed and only changed is left alone.
    if (eventType === 'rename') {
      const stat = statOf(filePath);
      if (!stat) {
        const pending = settling.get(filePath);
        if (pending) { clearTimeout(pending.timer); settling.delete(filePath); }
        unwatchLinksAt(filePath);
        report('unlink', filePath);
        return;
      }
      if (stat.isDirectory()) {
        if (isLink(filePath)) armLink(filePath);
        else void watchLinksUnder(filePath);
        report('addDir', filePath);
        return;
      }
      settle(filePath, true);
      return;
    }
    const stat = statOf(filePath);
    if (stat && stat.isDirectory()) return;
    settle(filePath, false);
  }

  function retryLater(root) {
    retries.set(root, setTimeout(() => { retries.delete(root); arm(root, true); }, rootRetryMs));
    retries.get(root).unref?.();
  }

  function arm(root, appeared) {
    if (closed || watchers.has(root)) return;
    const stat = statOf(root);
    if (!stat || !stat.isDirectory()) {
      retryLater(root);
      return;
    }
    let watcher;
    try {
      watcher = watchImpl(root, { recursive: true }, (eventType, fileName) => onRawEvent(root, eventType, fileName));
    } catch (error) {
      emitter.emit('error', error);
      retryLater(root);
      return;
    }
    watchers.set(root, watcher);
    // Forwarded so the host can fall back to polling on a resource error; the
    // handle is unusable either way, so the root is re-armed like a deleted one.
    watcher.on('error', (error) => {
      emitter.emit('error', error);
      if (watchers.get(root) === watcher) lose(root);
    });
    if (appeared) report('addDir', root);
    void watchLinksUnder(root);
  }

  // A deleted root ends its watch with an error or with renames of itself. Its
  // handle is closed, which lets the pending delete finish, and it is re-armed
  // once it exists again, as chokidar keeps watching a path that comes back.
  function lose(root) {
    if (links.has(root)) { loseLink(root); return; }
    const watcher = watchers.get(root);
    if (!watcher) return;
    watchers.delete(root);
    try { watcher.close(); } catch (_) {}
    unwatchLinksAt(root);
    report('unlinkDir', root);
    retryLater(root);
  }

  function isLink(filePath) {
    try { return fs.lstatSync(filePath).isSymbolicLink(); } catch (_) { return false; }
  }

  // A recursive fs.watch does not descend into a directory symlink or junction,
  // which chokidar followed. Each one inside a watched tree gets its own watch,
  // reported under the link's path so attribution sees the paths it expects.
  async function watchLinksUnder(dir) {
    const stack = [dir];
    while (stack.length > 0 && !closed) {
      const current = stack.pop();
      let entries;
      try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch (_) { continue; }
      for (const entry of entries) {
        const child = path.join(current, entry.name);
        if (ignored(child)) continue;
        if (entry.isSymbolicLink()) armLink(child);
        else if (entry.isDirectory()) stack.push(child);
      }
    }
  }

  // A link whose target contains the link itself, or a link it was reached
  // through, would be followed forever. Two links to the same place are both
  // watched, as chokidar watches both, so either can go away on its own.
  function leadsBackToItself(linkPath, target) {
    const within = (dir, parent) => dir === parent || dir.startsWith(parent + path.sep);
    let realParent;
    try { realParent = fs.realpathSync(path.dirname(linkPath)); } catch (_) { return true; }
    if (within(realParent, target)) return true;
    for (const [outer, outerTarget] of links) {
      if (linkPath.startsWith(outer + path.sep) && within(outerTarget, target)) return true;
    }
    return false;
  }

  // Returns false only when the link's target is missing, so a lost link is
  // retried until its target is back.
  function armLink(linkPath) {
    if (closed || watchers.has(linkPath)) return true;
    let target;
    try { target = fs.realpathSync(linkPath); } catch (_) { return false; }
    if (!statOf(target)?.isDirectory()) return false;
    if (leadsBackToItself(linkPath, target)) return true;
    let watcher;
    try {
      watcher = watchImpl(linkPath, { recursive: true }, (eventType, fileName) => onRawEvent(linkPath, eventType, fileName));
    } catch (error) {
      emitter.emit('error', error);
      return true;
    }
    watchers.set(linkPath, watcher);
    links.set(linkPath, target);
    watcher.on('error', (error) => {
      emitter.emit('error', error);
      if (watchers.get(linkPath) === watcher) loseLink(linkPath);
    });
    void watchLinksUnder(linkPath);
    return true;
  }

  // A link whose target is deleted stays in place, so nothing above it reports
  // the target coming back. It is retried while the link itself exists.
  function loseLink(linkPath) {
    unwatchLinksAt(linkPath);
    report('unlinkDir', linkPath);
    const retry = () => {
      retries.set(linkPath, setTimeout(() => {
        retries.delete(linkPath);
        if (closed || !isLink(linkPath)) return;
        if (armLink(linkPath)) report('addDir', linkPath);
        else retry();
      }, rootRetryMs));
      retries.get(linkPath).unref?.();
    };
    retry();
  }

  function unwatchLinksAt(removedPath) {
    for (const linkPath of links.keys()) {
      if (linkPath !== removedPath && !linkPath.startsWith(removedPath + path.sep)) continue;
      const watcher = watchers.get(linkPath);
      watchers.delete(linkPath);
      links.delete(linkPath);
      try { watcher?.close(); } catch (_) {}
    }
  }

  // Arm on the next turn, once the caller has attached its handlers: a root
  // that fails to watch reports through 'error' (the host falls back to
  // polling) instead of throwing out of construction with other roots open.
  setImmediate(() => {
    for (const root of roots) arm(root, false);
    if (!closed) emitter.emit('ready');
  });

  emitter.close = async () => {
    closed = true;
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
    for (const entry of settling.values()) clearTimeout(entry.timer);
    settling.clear();
    for (const watcher of watchers.values()) {
      try { watcher.close(); } catch (_) {}
    }
    watchers.clear();
    links.clear();
  };
  return emitter;
}

module.exports = {
  createRecursiveWatcher,
  recursiveWatchSupported
};
