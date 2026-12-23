import { watch, lstatSync } from 'node:fs';
import path from 'node:path';
import { isSkillPath } from './skills-sync.js';

const modelSettings = new Set(['llm-pi-ai', 'agent-default-model', 'subagent-model-selection-settings', 'codex-subscription']);
const sessionKey = /^[a-zA-Z0-9_-]{1,128}$/;
export const MAX_CHANGED_SESSIONS = 32;

// Watch the skills directories, never a recursive DSH home (it also contains
// history, credentials and our own writes). The fallback scan covers dropped
// OS events, absent homes, and platforms without recursive file notifications.
function watchSkills(home, includeSymlinks, onChange) {
  const root = path.join(home, 'skills');
  let parent, files, watched;
  function listen(dir, recursive, onEvent) {
    try {
      const handle = watch(dir, { persistent: false, recursive }, onEvent);
      handle.on('error', () => handle.close());
      return handle;
    } catch { return undefined; }
  }
  function attach() {
    const info = lstatSync(root, { throwIfNoEntry: false });
    const key = info && (info.isDirectory() || (includeSymlinks && info.isSymbolicLink())) ? `${info.dev}:${info.ino}` : undefined;
    if (key === watched) return false;
    files?.close();
    watched = key;
    if (!key) return false;
    files = listen(root, true, (_, name) => {
      // FSEvents also reports the root and ancestor directories when a file
      // changes. A directory notification is not a publishable skill edit.
      if (!name || !isSkillPath(name.split(path.sep).join('/'))) return;
      try {
        const file = lstatSync(path.join(root, name), { throwIfNoEntry: false });
        if (file?.isFile() || (includeSymlinks && file?.isSymbolicLink())) onChange();
      } catch { /* A transient file may already have been removed. */ }
    });
    return true;
  }
  function refresh() { try { return attach(); } catch { /* Unavailable or inaccessible root. */ } }
  parent = listen(home, false, (_, name) => {
    if (name?.toLowerCase() !== 'skills') return;
    if (refresh()) onChange();
  });
  refresh();
  return () => { parent?.close(); files?.close(); };
}

// Each peer owns one pending batch, including edits received while its previous
// snapshot is in flight. Self-generated history and the main timer never feed
// back into the change stream. A full scan subsumes a not-yet-started batch.
export function createChangeSync({ ctx, homes, getConfig, blocked, execute, applyingModels, delay = 2000 }) {
  const pending = new Map(), active = new Map(), disposers = [];
  let timer, enabled = false;
  function drain() {
    clearTimeout(timer);
    if (!enabled) return;
    let next = Infinity;
    for (const [id, task] of pending) {
      if (active.size >= 3) break;
      if (active.has(id)) continue;
      if (blocked()) { next = 1000; break; }
      const wait = task.due - Date.now();
      if (wait > 0) { next = Math.min(next, wait); continue; }
      pending.delete(id);
      active.set(id, task);
      void execute(id, task).catch(() => { /* The next reconciliation retries. */ }).finally(() => {
        active.delete(id);
        drain();
      });
    }
    if (Number.isFinite(next)) {
      timer = setTimeout(drain, next);
      timer.unref?.();
    }
  }
  function changed(scope, key, exceptDevice, onlyPeer) {
    const config = getConfig();
    if (!enabled || !config.scopes[scope] || (scope === 'sessions' && !sessionKey.test(key ?? ''))) return;
    const now = Date.now();
    for (const peer of config.peers) {
      if (!peer.enabled || peer.receiverBootstrap !== undefined || (exceptDevice && peer.deviceId === exceptDevice)
          || (onlyPeer && peer.id !== onlyPeer)) continue;
      const task = pending.get(peer.id) ?? { first: now, scopes: new Set(), ids: new Set() };
      if (task.full) continue;
      task.due = Math.min(now + delay, task.first + 10000);
      task.scopes.add(scope);
      if (scope === 'sessions') {
        task.ids.add(key);
        if (task.ids.size > MAX_CHANGED_SESSIONS) { task.full = true; task.ids.clear(); }
      }
      pending.set(peer.id, task);
    }
    drain();
  }
  function reconcile(waiting) {
    if (!enabled) return;
    for (const peer of getConfig().peers) {
      // A long-running full round must not build a backlog of timer ticks.
      if (!peer.enabled || active.get(peer.id)?.full || (waiting && !waiting.has(peer.id))) continue;
      pending.set(peer.id, { full: true, due: 0, recovery: Boolean(waiting) });
    }
    drain();
  }
  // An automatic catch-up can take many minutes. Its lane can service a new
  // batch between transfers, never while a previous write is in flight.
  function takeDue(id) {
    const task = pending.get(id);
    if (!task || task.full || !active.get(id)?.full || task.due > Date.now()) return;
    pending.delete(id);
    return task;
  }
  function stop() {
    enabled = false;
    clearTimeout(timer);
    pending.clear();
    for (const dispose of disposers.splice(0)) dispose();
  }
  function start() {
    stop(); enabled = true;
    const { scopes, skillOptions } = getConfig();
    function on(event, fn) {
      const off = ctx.on?.(event, fn);
      if (typeof off === 'function') disposers.push(off);
      else if (typeof ctx.off === 'function') disposers.push(() => ctx.off(event, fn));
    }
    if (scopes.sessions) {
      // One finished turn, not every token, tool result or partial message.
      on('session/event', (session, event) => {
        if (event.type === 'turn/end' || event.type === 'session/title') changed('sessions', session.id);
      });
      on('agent-preset/selected', id => changed('sessions', id));
      for (const name of ['workspace/session-archived', 'workspace/session-unarchiving']) on(name, ({ sessionId }) => changed('sessions', sessionId));
    }
    if (scopes.skills) for (const home of new Set(homes)) {
      disposers.push(watchSkills(home, skillOptions.includeSymlinks, () => changed('skills')));
    }
    if (scopes.models) on('settings/document-updated', ns => {
      if (modelSettings.has(ns) && !applyingModels()) changed('models');
    });
    if (scopes.plugins && !getConfig().pluginSync.sourcePeerId) on('plugin-manager/changed', () => changed('plugins'));
  }
  return { start, stop, changed, reconcile, takeDue };
}
