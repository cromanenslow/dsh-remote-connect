import path from 'node:path';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { normalizeComparePath } from './paths.js';

// Local policy only. Trash is a reversible archive + workspace detach, NOT
// deletion: even the compressed session log and its attachments stay in place.
const digest = value => createHash('sha256').update(value).digest('hex');
const hash = value => digest(JSON.stringify(value));
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const label = s => typeof s === 'string' && !/[\/\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s) ? s.trim().slice(0, 120) : '';
class ManagementError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}
const unavailable = () => new ManagementError(503, '会话管理状态不可验证，请在目标设备检查后重试');
const conflict = () => new ManagementError(409, '会话已变化或不唯一，请刷新后重新确认');
const busy = () => new ManagementError(409, '会话正在使用，不能操作');
const safeError = e => e instanceof ManagementError ? e : unavailable();
const assertReady = ok => { if (!ok) throw unavailable(); };

async function directories(root) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  return entries.filter(e => e.isDirectory()).map(e => e.name).sort();
}

// v4 only. Never derive labels from user/message, the built-in first-message
// fallback, cwd, or snippets. Hash every byte, not just the last event or mtime.
async function readLog(file, zipped) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    assertReady(stat.isFile() && stat.size <= 512 * 1024 * 1024);
    const bytes = await handle.readFile();
    const raw = zipped ? zstdDecompressSync(bytes, { maxOutputLength: 512 * 1024 * 1024 }) : bytes;
    // Walk newline boundaries rather than retaining a decoded copy of every line.
    const head = raw.indexOf(10);
    const header = JSON.parse(raw.toString('utf8', 0, head < 0 ? raw.length : head));
    assertReady(header.type === 'session' && header.version === 4 && validId(header.id)
      && !header.parentSession && !header.delegationDepth && !['side', 'subagent'].includes(header.origin));
    let title = '', lastEventTime = header.createdAt, eventCount = 0;
    for (let start = head + 1; head >= 0 && start < raw.length;) {
      const end = raw.indexOf(10, start);
      const line = raw.subarray(start, end < 0 ? raw.length : end);
      start = end < 0 ? raw.length : end + 1;
      eventCount++;
      if (start < raw.length && !line.includes('session/title')) continue;
      const event = JSON.parse(line.toString('utf8'));
      if (event.type === 'session/title') title = event.data?.source?.kind === 'fallback' ? '' : label(event.data?.title);
      if (start === raw.length) lastEventTime = event.time;
    }
    return { id: header.id, cwd: header.cwd, title: title || header.id.slice(-12),
      eventCount, lastEventTime: Number.isSafeInteger(lastEventTime) && lastEventTime >= 0 ? lastEventTime : Math.floor(stat.mtimeMs),
      fingerprint: hash([file, digest(bytes)]) };
  } finally { await handle.close(); }
}

async function logs(home, target, signal, cache) {
  const root = path.join(home, 'sessions'), result = new Map(), ambiguous = new Set();
  const seen = new Set();
  const projects = await directories(root).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  for (const project of projects) {
    const base = path.join(root, project);
    const names = target ? [target] : await directories(base);
    for (const name of names) {
      assertReady(!signal?.aborted);
      const folder = path.join(base, name);
      if (target) {
        const st = await fs.lstat(folder).catch(e => { if (e.code !== 'ENOENT') throw e; });
        if (!st) continue;
        if (!st.isDirectory()) throw conflict();
      }
      for (const suffix of ['.zstd', '']) {
        const file = path.join(folder, `session.v4.jsonl${suffix}`);
        const st = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
        if (!st) continue;
        try {
          assertReady(st.isFile());
          const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
          const cached = cache?.get(file);
          const log = cached?.stamp === stamp ? cached.log : await readLog(file, !!suffix).catch(() => null);
          if (cache) { cache.set(file, { stamp, log }); seen.add(file); }
          if (!log) { ambiguous.add(name); continue; }
          if (log.id !== name || result.has(log.id)) { ambiguous.add(log.id); ambiguous.add(name); }
          else result.set(log.id, log);
        } catch { ambiguous.add(name); }
      }
    }
  }
  if (target && ambiguous.has(target)) throw conflict();
  if (cache) for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
  for (const id of ambiguous) result.delete(id);
  return result;
}

function decode(text) {
  const { data, checksum } = JSON.parse(text);
  assertReady(data.version === 1 && data.pending === null && Array.isArray(data.entries) && checksum === hash(data));
  const map = new Map();
  for (const record of data.entries) {
    const { id, token, trash } = record;
    assertReady(validId(id) && !map.has(id) && validId(token));
    if (trash !== null) assertReady(hex(trash.fingerprint) && typeof trash.archived === 'boolean' && typeof trash.pinned === 'boolean'
      && !(trash.archived && trash.pinned) && (trash.workspace === null || typeof trash.workspace === 'string' && trash.workspace.length > 0)
      && (trash.before == null || validId(trash.before)));
    map.set(id, record);
  }
  return map;
}

// Persist the intent *before* touching the registry. An interrupted transaction
// or invalid checksum must never silently become an empty exclusion list.
async function persist(file, map, pending = null) {
  const data = { version: 1, pending, entries: [...map.values()] };
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ data, checksum: hash(data) }), { flag: 'wx', mode: 0o600, flush: true });
  await fs.rename(temp, file);
}

function registryView(registry) {
  const all = registry.list(), pins = registry.pinnedSessionIds, archives = registry.archivedSessionIds;
  assertReady([all, pins, archives].every(Array.isArray));
  const members = new Map();
  for (const ws of all) {
    const ids = ws.sessionIds;
    assertReady(Array.isArray(ids));
    ids.forEach((id, i) => members.set(id, members.has(id) ? null : { ws, before: ids[i + 1] ?? null }));
  }
  return { all, members, pins: new Set(pins), archives: new Set(archives) };
}
function nativeState(registry, log, record, view = registryView(registry)) {
  const { id, cwd } = log;
  const { members, all, pins, archives } = view;
  const member = members.get(id);
  if (member === null) throw conflict();
  const ws = member?.ws ?? all.find(w => w.id === record?.trash?.workspace)
    ?? all.find(w => cwd && normalizeComparePath(w.path) === normalizeComparePath(cwd));
  const archived = archives.has(id), pinned = pins.has(id);
  assertReady(!(archived && pinned) && (!ws || typeof ws.id === 'string' && !!ws.id));
  return { ws, archived, pinned, listed: !!member, before: member?.before };
}

// DSH AgentStatus is idle | running; absence of a status is not proof of idle.
const activeAgent = a => !!a && a.status !== 'idle';
function activeIds(agents) {
  const list = agents?.list?.();
  assertReady(Array.isArray(list));
  return new Set(list.filter(activeAgent).map(a => {
    const id = a?.session?.id ?? a?.sessionId ?? a?.id;
    assertReady(typeof id === 'string');
    return id;
  }));
}
function row(log, state, record, active) {
  const { id, title, lastEventTime, eventCount, fingerprint } = log;
  const { ws, archived, pinned, listed } = state;
  const fields = { id, title, workspace: label(ws?.title) || '未命名工作区', lastEventTime, eventCount,
    archived, pinned, active, trashed: !!record?.trash };
  return { ...fields, revision: hash([fields, fingerprint, ws?.id, ws?.path, ws?.title, listed, state.before, record ?? null]) };
}

export function createSessionManagement({ dir, getOptions, signal }) {
  const file = path.join(dir, 'session-management.json');
  const cache = new Map(); // list only: never reused for a write decision
  let records, pending, queue = Promise.resolve();
  const serial = fn => {
    const result = queue.then(fn).catch(e => { throw safeError(e); });
    queue = result.catch(() => {});
    return result;
  };
  const ready = () => assertReady(records && !signal?.aborted);
  async function init() {
    if (records) return;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (info) {
      assertReady(info.isFile());
      records = decode(await fs.readFile(file, 'utf8'));
    } else records = new Map();
  }
  async function list() {
    ready();
    const { dshHome, workspaceRegistry: registry, agents } = getOptions();
    const sessions = await logs(dshHome, undefined, signal, cache);
    const active = activeIds(agents), view = registryView(registry);
    return [...sessions.values()].map(log => {
      const record = records.get(log.id);
      return row(log, nativeState(registry, log, record, view), record, active.has(log.id) || activeAgent(agents.get?.(log.id)));
    });
  }
  async function apply(input, check) {
    ready();
    const { id, revision, action } = input ?? {};
    if (!validId(id) || !hex(revision) || !['archive', 'unarchive', 'trash', 'restore'].includes(action)
      || Object.keys(input).length !== 3 || typeof check !== 'function') throw new ManagementError(400, '请指定单条会话和有效操作');
    const { dshHome, workspaceRegistry: registry, agents } = getOptions();
    const record = records.get(id), saved = record?.trash;
    const read = async () => {
      const log = (await logs(dshHome, id, signal)).get(id);
      if (!log) throw new ManagementError(404, '会话不存在或无法读取');
      return log;
    };
    const log = await read();
    const inactive = () => { if (activeIds(agents).has(id) || activeAgent(agents.get?.(id))) throw busy(); };
    const guard = () => {
      ready();
      try { if (check() === false) throw conflict(); }
      catch (e) { throw new ManagementError([400, 403, 409, 503].includes(e?.statusCode) ? e.statusCode : 409, '操作授权已变化，请重新确认'); }
      inactive();
    };
    const original = nativeState(registry, log, record);
    const { ws, listed, archived, pinned } = original;
    inactive();
    if (row(log, original, record, false).revision !== revision || !!saved !== (action === 'restore')
      || action === 'archive' && archived || action === 'unarchive' && !archived
      || saved && (!archived || listed || saved.fingerprint !== log.fingerprint || saved.workspace && saved.workspace !== ws?.id)) throw conflict();
    if (action === 'trash' && listed) {
      assertReady(typeof ws.attachSession === 'function' && typeof ws.detachSession === 'function');
      if (ws.status && await ws.status() !== 'ok') throw conflict();
    }
    const next = new Map(records);
    next.set(id, { id, token: randomUUID(), trash: action === 'trash'
      ? { fingerprint: log.fingerprint, archived, pinned, workspace: listed ? ws.id : null,
          before: original.before === null || validId(original.before) ? original.before : undefined } : null });
    const destination = saved ? { archived: saved.archived, pinned: saved.pinned, listed: !!saved.workspace, before: saved.before }
      : { archived: action !== 'unarchive', pinned: false, listed: action === 'trash' ? false : listed };
    const verify = (expected, policy) => {
      const actual = nativeState(registry, log, policy);
      if (actual.ws?.id !== ws?.id || actual.archived !== expected.archived || actual.pinned !== expected.pinned
        || actual.listed !== expected.listed) throw conflict();
      return actual;
    };
    // Native archiveSession without stopActivity rejects active work and drops
    // the pin atomically. Reattach before unarchiving; restore pins last.
    async function transition(to, rollback = false) {
      const step = async (owner, method, ...args) => {
        if (rollback) inactive(); else guard();
        await owner[method](id, ...args);
      };
      const policy = saved ? record : next.get(id);
      const current = () => nativeState(registry, log, policy);
      if (to.archived && !current().archived) await step(registry, 'archiveSession');
      if (to.listed !== current().listed) {
        if (!current().archived) throw conflict();
        await step(ws, to.listed ? 'attachSession' : 'detachSession');
        if (current().listed !== to.listed) throw conflict();
        // Native attach prepends. Restore the previous slot when its anchor
        // still exists; never reorder any other session to recreate a lost one.
        if (to.listed && to.before !== undefined && current().before !== to.before
          && typeof ws.insertSessionBefore === 'function' && (to.before === null || ws.sessionIds.includes(to.before))) {
          await step(ws, 'insertSessionBefore', to.before ?? undefined);
          if (current().before !== to.before) throw conflict();
        }
      }
      if (!to.archived && current().archived) await step(registry, 'unarchiveSession');
      if (to.pinned && !current().pinned) await step(registry, 'pinSession');
      return verify(to, policy);
    }
    guard();
    pending = id;
    let started = false;
    try {
      await persist(file, records, id);
      const fresh = await read();
      guard();
      if (row(fresh, verify(original, record), record, false).revision !== revision) throw conflict();
      started = true;
      await transition(destination);
      if ((await read()).fingerprint !== log.fingerprint) throw conflict();
      guard();
      const after = row(log, verify(destination, next.get(id)), next.get(id), false);
      await persist(file, next);
      records = next;
      return after;
    } catch (error) {
      try {
        if (started) {
          if ((await read()).fingerprint !== log.fingerprint) throw conflict();
          await transition(original, true);
        }
        await persist(file, records);
      } catch { records = undefined; throw unavailable(); }
      if (error?.name === 'WorkspaceActiveSessionError') throw busy();
      throw safeError(error);
    } finally { pending = undefined; }
  }
  return {
    init: () => serial(init), list: () => serial(list), apply: (input, check) => serial(() => apply(input, check)),
    blocked: id => !records || pending === id || !!records.get(id)?.trash,
    blockedIds() { ready(); return [...new Set([...records.keys()].filter(id => records.get(id).trash).concat(pending ? [pending] : []))]; },
    protectedFlags: id => !records || pending === id || records.has(id),
  };
}
