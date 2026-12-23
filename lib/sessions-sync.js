import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { encodeSegment, projectKey, resolveDshHome, resolveWorkspaceKey, resolveLocalWorkspaceCwd,
  normalizeComparePath, pathBaseNameAnyOS, isAbsoluteLocalPath } from './paths.js';
import { attachmentInventory, embedSessionAttachments, ensureSessionAttachments, sessionAttachmentRefs } from './session-attachments.js';
import { sessionFacts } from './session-devices.js';

const plain = 'session.v4.jsonl';
const compressed = `${plain}.zstd`;
const workspaceMarker = '.dsh-sync-workspace.json';
const managedWorkspaces = (home) => path.join(home, 'workspaces', 'dsh-cross-sync');
const workspaceText = (value) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180) : '';
const MAX_LOG = 512 * 1024 * 1024;
const decompress = (bytes) => zstdDecompressSync(bytes, { maxOutputLength: MAX_LOG });
const compressFrame = (bytes) => zstdCompressSync(bytes, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
// The JSONL backend reads the first frame independently and requires exactly one header line.
function encodeSession(headerLine, eventLines) {
  const head = compressFrame(Buffer.from(`${headerLine}\n`));
  return eventLines.length ? Buffer.concat([head, compressFrame(Buffer.from(`${eventLines.join('\n')}\n`))]) : head;
}

// The old sync writer used Node's default, non-checksummed single frame. Match
// exactly one complete frame, not native multi-frame files or torn writes.
function legacySingleFrame(bytes) {
  if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0xfd2fb528) return false;
  const descriptor = bytes[4];
  if (descriptor & 0x1c) return false;
  const single = Boolean(descriptor & 0x20), dictionary = descriptor & 3, size = descriptor >>> 6;
  let offset = 5 + Number(!single) + (dictionary === 3 ? 4 : dictionary) + (size ? 1 << size : Number(single));
  while (offset + 3 <= bytes.length) {
    const block = bytes.readUIntLE(offset, 3), kind = (block >>> 1) & 3;
    if (kind === 3) return false;
    offset += 3 + (kind === 1 ? 1 : block >>> 3);
    if (block & 1) return offset === bytes.length;
  }
  return false;
}
const comparePath = (a, b) => normalizeComparePath(a) === normalizeComparePath(b);
const canonical = (value) => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])])) : value;
const hashFor = ({ cwd: _cwd, ...header }, events) => createHash('sha256')
  .update(JSON.stringify(canonical(header))).update('\n').update(events.join('\n')).digest('hex');

function parse(bytes) {
  // Normalize Windows CRLF framing without reserializing event JSON.
  const lines = bytes.toString('utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const [head, ...events] = lines;
  const header = JSON.parse(head);
  if (header?.type !== 'session' || header.version !== 4 || typeof header.id !== 'string' || !header.id) {
    throw new Error('Invalid v4 session header');
  }
  return { header, events, contentHash: hashFor(header, events) };
}

async function readFileSession(filePath) {
  const bytes = await fs.readFile(filePath);
  const zipped = filePath.endsWith('.zstd');
  return { ...parse(zipped ? decompress(bytes) : bytes), bytes, zipped };
}

async function activeIds(agents, strict = false) {
  try {
    const list = await agents?.list?.();
    if (strict && !Array.isArray(list)) throw new Error('无法确认会话是否正在使用');
    return new Set((list ?? []).map((a) => a?.session?.id ?? a?.sessionId ?? a?.id));
  } catch (err) { if (strict) throw err; return new Set(); }
}

async function isActive(agents, id, strict = false) {
  try { if (await agents?.get?.(id)) return true; } catch { /* Try list instead. */ }
  return (await activeIds(agents, strict)).has(id);
}

async function directories(dir) {
  try { return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort(); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

async function workspaceInfo(dshHome, registry) {
  let data = {}, live = [];
  try { data = JSON.parse(await fs.readFile(path.join(dshHome, 'storages', 'workspace.json'), 'utf8')) ?? {}; } catch { /* Optional store. */ }
  try { live = await registry?.list?.() ?? []; } catch { /* Registry may not be loaded. */ }
  const global = data.global ?? data;
  const workspaces = new Map();
  for (const [id, item] of Object.entries(data.tables?.workspaces ?? data.workspaces ?? {})) {
    if (typeof item?.path === 'string') workspaces.set(normalizeComparePath(item.path), { id: item.id ?? id, path: item.path, title: item.title });
  }
  for (const item of live) {
    if (typeof item?.path === 'string') workspaces.set(normalizeComparePath(item.path), { id: item.id, path: item.path, title: item.title, isDefault: item.isDefault, sessionIds: item.sessionIds });
  }
  const list = [...workspaces.values()].map((ws) => ({ ...ws, isDefault: !!ws.isDefault
    || (!!global.defaultWorkspaceId && ws.id === global.defaultWorkspaceId) }));
  const managedRoot = await fs.realpath(managedWorkspaces(dshHome)).catch(() => null);
  if (managedRoot) await Promise.all(list.filter(ws => comparePath(path.dirname(ws.path), managedRoot)).map(async ws => {
    try {
      const info = JSON.parse(await fs.readFile(path.join(ws.path, workspaceMarker), 'utf8'));
      ws.syncKey = workspaceText(info.key);
    } catch { /* Unregistered or unavailable workspace metadata. */ }
  }));
  const defaultWorkspaceCwd = (list.find((ws) => ws.isDefault) ?? list.find((ws) => pathBaseNameAnyOS(ws.path).toLowerCase() === 'default-workspace'))?.path
    ?? path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
  return { workspaces: list, defaultWorkspaceCwd,
    pinned: new Set(Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds : []),
    archived: new Set(Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : []) };
}

export async function scanLocalSessions({ dshHome = resolveDshHome(), workspaceRegistry, agents, workspaceMappings = [], attachmentStore, withAttachments = false, onlyId, selectedIds, summaryCache, includeFacts = false, blockedSession } = {}) {
  const { workspaces, defaultWorkspaceCwd, pinned, archived } = await workspaceInfo(dshHome, workspaceRegistry);
  const active = await activeIds(agents);
  const sessions = [];
  const attachmentCache = new Map();
  // Only the settings overview may reuse metadata. Never cache log bodies or
  // use this shortcut for sync manifests, attachment checks or point reads.
  const cache = !withAttachments && onlyId === undefined && !selectedIds && summaryCache;
  const seen = cache && new Set();
  const home = path.join(dshHome, 'sessions');
  for (const project of await directories(home)) {
    // Point reads and imports don't need to decompress the other session logs.
    const candidates = onlyId !== undefined ? [encodeSegment(onlyId)] : selectedIds ? [...selectedIds].map(encodeSegment) : await directories(path.join(home, project));
    for (const session of candidates) {
      const dir = path.join(home, project, session);
      if ((onlyId !== undefined || selectedIds) && !await fs.lstat(dir).then(stat => stat.isDirectory(), () => false)) continue;
      // On POSIX DSH retains the lock inode after releasing flock. Its presence
      // cannot establish activity, and Windows uses a kernel semaphore instead.
      for (const name of [compressed, plain]) {
        const filePath = path.join(dir, name);
        try {
          const stat = await fs.lstat(filePath);
          if (!stat.isFile()) continue;
          const stamp = cache && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
          let metadata = cache && cache.get(filePath), events;
          if (!metadata || metadata.stamp !== stamp || (includeFacts && !metadata.facts)) {
            const log = await readFileSession(filePath);
            events = log.events;
            let lastTime;
            try { lastTime = JSON.parse(events.at(-1))?.time; } catch { /* Use mtime for no valid tail. */ }
            const { id, cwd, createdAt, agentPreset } = log.header;
            metadata = { stamp, id, cwd, createdAt, agentPreset, eventCount: events.length, contentHash: log.contentHash,
              ...(includeFacts && { facts: sessionFacts(log.header, events) }),
              lastEventTime: Number.isFinite(lastTime) ? lastTime : stat.mtimeMs,
              legacyFrame: log.zipped && events.length > 0 && legacySingleFrame(log.bytes) && isAbsoluteLocalPath(cwd)
                && projectKey(cwd) === project && encodeSegment(id) === session };
            if (cache) cache.set(filePath, metadata);
          }
          if (cache) seen.add(filePath);
          const { id, cwd, createdAt, agentPreset, eventCount, contentHash, lastEventTime, legacyFrame } = metadata;
          if (blockedSession?.(id) || (onlyId !== undefined && id !== onlyId) || (selectedIds && !selectedIds.has(id))) continue;
          const workspace = cwd && workspaces.find(ws => comparePath(ws.path, cwd));
          const match = resolveWorkspaceKey(cwd, workspaceMappings, workspaces);
          sessions.push({ id, cwd, originalCwd: cwd, createdAt, agentPreset, filePath,
            ...(includeFacts && { facts: metadata.facts }),
            workspaceKey: match.matchedBy !== 'mapping' && workspace?.syncKey ? workspace.syncKey : match.key,
            workspaceTitle: workspace?.title ?? pathBaseNameAnyOS(cwd),
            workspaceListed: workspaceRegistry && cwd ? Boolean(workspace?.sessionIds?.includes(id)) : undefined,
            attachments: withAttachments ? await attachmentInventory(sessionAttachmentRefs(events), attachmentStore, attachmentCache) : undefined,
            eventCount, contentHash, lastEventTime, legacyFrame, logBytes: stat.size,
            pinned: pinned.has(id), archived: archived.has(id), active: active.has(id) });
          break;
        } catch { /* Partial or damaged logs should not break the scan. */ }
      }
    }
  }
  if (cache) for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file);
  return { sessions, workspaces: workspaces.map(({ sessionIds, ...workspace }) => ({ ...workspace, sessionCount: sessionIds?.length })), defaultWorkspaceCwd };
}

export async function readSessionAttachmentRefs(entry) {
  const { header, events } = await readFileSession(entry.filePath);
  if (entry.id !== header.id) throw new Error('Session changed during transfer');
  return sessionAttachmentRefs(events);
}

export const validSessionBase = base => Number.isSafeInteger(base?.eventCount) && base.eventCount >= 0
  && typeof base.contentHash === 'string' && /^[a-f0-9]{64}$/.test(base.contentHash);

export function forkId(id, name, contentHash) {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'peer';
  return `${id}-sync-${slug}-${contentHash.slice(0, 12)}`;
}

// A fork's id is part of the hashed header. A matching filename, event count
// or short hash alone never proves delivery. Recompute the *full* hash under
// both ids using the local side's actual event bytes. A real fast-forward or
// an attachment/flag change must still go through the ordinary planner.
export async function verifiedFork({ item, target, direction }, destination, sourceName, lookup) {
  if (!validSessionBase(item) || !validSessionBase(target) || !target.eventCount || target.id !== item.id
      || item.contentHash === target.contentHash || target.eventCount > item.eventCount) return false;
  const id = forkId(item.id, sourceName, item.contentHash);
  let matches = destination.filter(row => row.id === id);
  if (matches.length > 1 || (!matches.length && (direction !== 'push' || !lookup))) return false;
  const local = direction === 'push' ? item : matches[0];
  let log;
  try { log = await readFileSession(local.filePath); } catch { return false; }
  if (log.header.id !== local.id || log.contentHash !== local.contentHash || log.events.length !== item.eventCount) return false;
  const header = { ...log.header, id: item.id };
  if (target.eventCount < item.eventCount && hashFor(header, log.events.slice(0, target.eventCount)) === target.contentHash) return false;
  // A change-only manifest omits unrelated ids. Check one candidate only
  // after ruling out an ordinary fast-forward using the local event bytes.
  if (!matches.length) matches = await lookup(id);
  const fork = matches[0];
  if (matches.length !== 1 || !validSessionBase(fork) || fork.id !== id || fork.eventCount !== item.eventCount
      || fork.pinned !== item.pinned || fork.archived !== item.archived || fork.workspaceKey !== item.workspaceKey
      || (item.workspaceListed === true && fork.workspaceListed !== true)) return false;
  if (hashFor(header, log.events) !== item.contentHash || hashFor({ ...header, id }, log.events) !== fork.contentHash) return false;
  const refs = sessionAttachmentRefs(log.events);
  const complete = row => {
    if (!refs.size) return true;
    const { available, absent } = row.attachments ?? {};
    if (!Array.isArray(available) || !Array.isArray(absent) || absent.length) return false;
    const have = new Set(available);
    return [...refs.keys()].every(key => have.has(key));
  };
  // A complete destination proves delivery. Suppressing the opposite transfer
  // is separately allowed only when the source also has every attachment.
  return complete(fork) && { fork, bothComplete: complete(item) };
}

export async function readSessionTransferPayload(entry, { attachmentStore, signal, includeAttachments = false, knownAttachments = [], base, deviceTags } = {}) {
  const { header, events, contentHash, bytes, zipped } = await readFileSession(entry.filePath);
  if (entry.id !== header.id) throw new Error('Session changed during transfer');
  // Count alone is not ancestry. A fork must take the ordinary full-log path.
  const delta = validSessionBase(base) && base.eventCount <= events.length && hashFor(header, events.slice(0, base.eventCount)) === base.contentHash
    ? { contentHash: base.contentHash, eventCount: base.eventCount } : null;
  // Native append logs often have thousands of small independent frames. Pack
  // them into a standard two-frame log on the wire, including for older peers.
  let wire = zipped && bytes.length < 65536 && !delta ? bytes : encodeSession(JSON.stringify(header), delta ? events.slice(delta.eventCount) : events);
  if (!delta && zipped && bytes.length < wire.length) wire = bytes;
  let time;
  try { time = JSON.parse(events.at(-1))?.time; } catch { /* Fall back to scan time. */ }
  return { id: header.id, workspaceKey: entry.workspaceKey, workspaceTitle: entry.workspaceTitle, workspaceListed: entry.workspaceListed, originalCwd: header.cwd, createdAt: header.createdAt,
    eventCount: events.length, lastEventTime: Number.isFinite(time) ? time : entry.lastEventTime, contentHash,
    pinned: entry.pinned, archived: entry.archived, agentPreset: header.agentPreset,
    ...(deviceTags && { deviceTags: deviceTags(header.id, sessionFacts(header, events)) }),
    dataBase64: wire.toString('base64'), ...(delta && { delta }),
    ...(includeAttachments && { attachments: await embedSessionAttachments(sessionAttachmentRefs(events), attachmentStore, signal, knownAttachments) }) };
}

async function attach(registry, cwd, id, title, { existingOnly = false } = {}) {
  if (!registry) return;
  const existing = await registry.resolveByPath?.(cwd) ?? (await registry.list?.() ?? []).find((ws) => comparePath(ws.path, cwd));
  const ws = existing ?? (existingOnly ? undefined : await registry.create(cwd, title));
  if (ws && !ws.sessionIds?.includes(id)) await ws.attachSession(id);
}

async function reattach(registry, dshHome, cwd, id, title, sourceListed) {
  if (!registry || !await directoryExists(cwd)) return;
  const root = await fs.realpath(managedWorkspaces(dshHome)).catch(() => null);
  const managed = root && comparePath(path.dirname(cwd), root);
  await attach(registry, cwd, id, title, { existingOnly: !managed && sourceListed !== true });
}

async function destination(payload, remoteCwd, dshHome, mappings, workspaces, defaultCwd) {
  const key = workspaceText(payload.workspaceKey) || workspaceText(pathBaseNameAnyOS(remoteCwd)).toLowerCase() || 'default-workspace';
  const title = workspaceText(payload.workspaceTitle) || workspaceText(pathBaseNameAnyOS(remoteCwd)) || key;
  const existing = workspaces.find(ws => ws.syncKey === key);
  const explicit = mappings.find(row => row?.key === key && isAbsoluteLocalPath(row.localPath));
  if (explicit) return { cwd: explicit.localPath, title: workspaceText(explicit.label) || title };
  if (key === 'default-workspace') return { cwd: defaultCwd };
  if (existing && await directoryExists(existing.path)) return { cwd: existing.path, title };
  // Remote absolute paths are labels only unless the user already registered that directory.
  const registered = remoteCwd && workspaces.find(ws => comparePath(ws.path, remoteCwd));
  const match = resolveLocalWorkspaceCwd(key, registered?.path, [], workspaces, defaultCwd);
  if (match.matchedBy !== 'fallback' && await directoryExists(match.cwd)) return { cwd: match.cwd, title };
  const root = managedWorkspaces(dshHome);
  await fs.mkdir(root, { recursive: true });
  const canonicalRoot = await fs.realpath(root);
  const cwd = path.join(canonicalRoot, createHash('sha256').update(key.normalize('NFC').toLowerCase()).digest('hex').slice(0, 24));
  await fs.mkdir(cwd, { recursive: true });
  if (!comparePath(await fs.realpath(cwd), cwd)) throw new Error('Synced workspace folder redirects elsewhere');
  await fs.writeFile(path.join(cwd, workspaceMarker), JSON.stringify({ key }), { mode: 0o600, flag: 'wx' })
    .catch(err => { if (err.code !== 'EEXIST') throw err; });
  return { cwd, title };
}

async function flags(registry, id, payload, local) {
  if (!registry) return;
  // Archives and pins are mutually exclusive in the DSH registry.
  const operations = [];
  if (payload.archived === true && !local?.archived) operations.push('archiveSession');
  if (payload.archived === false && local?.archived !== false) operations.push('unarchiveSession');
  if (payload.pinned === true && payload.archived !== true && !local?.pinned) operations.push('pinSession');
  if (payload.pinned === false && local?.pinned !== false) operations.push('unpinSession');
  for (const op of operations) { try { await registry[op]?.(id); } catch { /* Best effort. */ } }
}

const directoryExists = async (cwd) => isAbsoluteLocalPath(cwd) && await fs.stat(cwd).then((stat) => stat.isDirectory(), () => false);
const isPrefix = (a, b) => a.length < b.length && a.every((line, i) => line === b[i]);
const skippedActive = (id) => ({ status: 'skipped-active', id, reason: 'Session is currently running on this machine' });

export async function repairLegacySyncedSessions({ dshHome = resolveDshHome(), workspaceRegistry, agents, signal, blockedSession } = {}) {
  const result = { repaired: 0, attached: 0, failed: 0, skippedActive: 0, errors: [] };
  if (!workspaceRegistry) return result;
  // Offline copies have no agent service. In the live application never
  // interpret a registry error as proof that a log is safe to replace.
  const inUse = id => isActive(agents, id, Boolean(agents));
  const root = path.join(dshHome, 'sessions');
  const backupRoot = path.join(dshHome, 'state', 'dsh-cross-sync', 'session-frame-backups');
  const pending = new Map();
  for (const project of await directories(root)) for (const idDir of await directories(path.join(root, project))) {
    signal?.throwIfAborted();
    const file = path.join(root, project, idDir, compressed);
    if (!await fs.lstat(file).then(stat => stat.isFile(), () => false)) continue;
    const backup = path.join(backupRoot, project, idDir, compressed);
    try {
      const bytes = await fs.readFile(file);
      const legacy = legacySingleFrame(bytes);
      if (!legacy && !await fs.lstat(backup).then(stat => stat.isFile(), () => false)) continue;
      const raw = decompress(bytes);
      const { header, events, contentHash } = parse(raw);
      const { cwd, id } = header;
      if (blockedSession?.(id) || !events.length || !isAbsoluteLocalPath(cwd) || projectKey(cwd) !== project || encodeSegment(id) !== idDir) continue;
      if (await inUse(id)) { result.skippedActive++; continue; }
      if (legacy) {
        for (const line of events) if (typeof JSON.parse(line)?.type !== 'string') throw new Error('Invalid event in legacy session');
        await fs.mkdir(path.dirname(backup), { recursive: true, mode: 0o700 });
        await fs.writeFile(backup, bytes, { flag: 'wx', mode: 0o600 }).catch(async err => {
          if (err.code !== 'EEXIST' || !bytes.equals(await fs.readFile(backup))) throw err;
        });
        const tmp = path.join(path.dirname(file), `session-${randomUUID()}.tmp`);
        try {
          await fs.writeFile(tmp, encodeSession(raw.toString('utf8').split(/\r?\n/, 1)[0], events), { flag: 'wx', mode: 0o600 });
          if (await inUse(id) || !bytes.equals(await fs.readFile(file))) { result.skippedActive++; continue; }
          signal?.throwIfAborted();
          await fs.rename(tmp, file);
          result.repaired++;
        } finally { await fs.unlink(tmp).catch(() => {}); }
      } else if (parse(decompress(await fs.readFile(backup))).contentHash !== contentHash) continue;
      if (await directoryExists(cwd)) pending.set(id, cwd);
    } catch (err) {
      signal?.throwIfAborted();
      result.failed++;
      if (result.errors.length < 5) result.errors.push(String(err.message || err));
    }
  }
  // Fix all artifacts before asking the registry to validate any one of them.
  for (const [id, cwd] of pending) {
    signal?.throwIfAborted();
    try {
      const ws = (await workspaceRegistry.list()).find(row => comparePath(row.path, cwd));
      if (!ws || blockedSession?.(id) || ws.sessionIds.includes(id) || await inUse(id)) continue;
      await ws.attachSession(id);
      if (ws.sessionIds.includes(id)) result.attached++;
    } catch (err) {
      result.failed++;
      if (result.errors.length < 5) result.errors.push(String(err.message || err));
    }
  }
  return result;
}

export async function importSessionTransferPayload(payload, { dshHome = resolveDshHome(), workspaceRegistry, agents,
  workspaceMappings = [], sourceDeviceName, attachmentStore, signal, allowAttachmentPayload = false, allowDelta = false, onImported, checkSession, protectedFlags } = {}) {
  const { id, dataBase64 } = payload ?? {};
  if (typeof id !== 'string' || !id || typeof dataBase64 !== 'string' || !dataBase64) throw new TypeError('Invalid session payload');
  checkSession?.(id);
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.toString('base64') !== dataBase64) throw new TypeError('Invalid session base64');
  const options = { dshHome, workspaceRegistry, agents, workspaceMappings };
  const raw = decompress(bytes);
  const remote = parse(raw);
  const delta = payload.delta;
  const staleBase = () => new Error('会话基线已变更，请在下次同步时重新核对。');
  let basePath;
  if (delta !== undefined) {
    if (!allowDelta || !validSessionBase(delta) || !validSessionBase(payload) || remote.header.id !== id
      || payload.eventCount !== delta.eventCount + remote.events.length) throw new Error('Invalid session delta');
    const matches = (await scanLocalSessions({ ...options, onlyId: id })).sessions;
    if (matches.length !== 1) throw staleBase();
    basePath = matches[0].filePath;
    const current = await readFileSession(basePath);
    if (current.header.id !== id || current.events.length !== delta.eventCount || current.contentHash !== delta.contentHash) throw staleBase();
    const prefix = current.events.join('\n');
    if (raw.length + Buffer.byteLength(prefix) + Number(current.events.length > 0) > MAX_LOG) throw new Error('Session too large');
    remote.events = current.events.concat(remote.events);
    remote.contentHash = hashFor(remote.header, remote.events);
  }
  if (remote.header.id !== id || (payload.contentHash !== undefined && payload.contentHash !== remote.contentHash)) {
    throw new Error('Session payload integrity check failed');
  }
  for (const line of remote.events) {
    const event = JSON.parse(line);
    if (typeof event?.type !== 'string') throw new Error('Invalid session event');
  }
  if (payload.attachments !== undefined && !allowAttachmentPayload) throw new Error('Attachment transfer requires a paired device on the private network');
  // Restore the objects even if this log is already present or active. They're
  // immutable; an existing session should become resumable without rewriting it.
  await ensureSessionAttachments(sessionAttachmentRefs(remote.events), payload.attachments ?? [], attachmentStore, signal);
  if (await isActive(agents, id)) return skippedActive(id);
  const { sessions, workspaces, defaultWorkspaceCwd } = await scanLocalSessions({ ...options, onlyId: id });
  const matches = sessions.filter((entry) => entry.id === id);
  if (matches.some((entry) => entry.active)) return skippedActive(id);
  let local;
  for (const entry of matches) {
    if (await directoryExists(entry.cwd)) { local = entry; break; }
  }
  local ??= matches[0];
  if (delta && (matches.length !== 1 || local?.filePath !== basePath)) throw staleBase();
  const targetWorkspace = await directoryExists(local?.cwd) ? { cwd: local.cwd }
    : await destination(payload, remote.header.cwd ?? payload.originalCwd, dshHome, workspaceMappings, workspaces, defaultWorkspaceCwd);
  let localCwd = targetWorkspace.cwd;
  let targetId = id, status = 'imported';
  if (local) {
    const current = await readFileSession(local.filePath);
    if (delta && current.contentHash !== delta.contentHash) throw staleBase();
    if (current.contentHash === remote.contentHash || isPrefix(remote.events, current.events)) {
      await reattach(workspaceRegistry, dshHome, local.cwd, id, workspaceText(payload.workspaceTitle) || workspaceText(payload.workspaceKey), payload.workspaceListed);
      if (!protectedFlags?.(id)) await flags(workspaceRegistry, id, payload, local);
      return { status: 'unchanged', id, targetId, localCwd,
        ...(current.contentHash !== remote.contentHash ? { reason: 'local_is_newer' } : {}) };
    }
    if (!current.events.length || isPrefix(current.events, remote.events)) status = 'updated';
    else {
      status = 'forked';
      targetId = forkId(id, sourceDeviceName, remote.contentHash);
      checkSession?.(targetId);
      const { sessions: forks } = await scanLocalSessions({ ...options, onlyId: targetId });
      const fork = forks[0];
      if (fork) {
        const saved = await readFileSession(fork.filePath);
        if (forks.length !== 1 || saved.header.id !== targetId || saved.events.length < remote.events.length
            || hashFor({ ...saved.header, id }, saved.events.slice(0, remote.events.length)) !== remote.contentHash) {
          throw new Error('Existing conflict copy differs; both sessions were preserved');
        }
        await reattach(workspaceRegistry, dshHome, fork.cwd, targetId, workspaceText(payload.workspaceTitle) || workspaceText(payload.workspaceKey), payload.workspaceListed);
        if (!protectedFlags?.(targetId)) await flags(workspaceRegistry, targetId, payload, fork);
        return { status: 'unchanged', id, targetId, localCwd: fork.cwd };
      }
    }
  }
  const segment = encodeSegment(targetId);
  if (segment.length > 255 || /[.]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) throw new Error('Nonportable session id');
  await fs.mkdir(localCwd, { recursive: true });
  localCwd = await fs.realpath(localCwd);
  const dir = path.join(dshHome, 'sessions', projectKey(localCwd), segment);
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, compressed);
  const tmp = path.join(dir, `session-${randomUUID()}.tmp`);
  try {
    const head = JSON.stringify({ ...remote.header, id: targetId, cwd: localCwd });
    await fs.writeFile(tmp, encodeSession(head, remote.events), { flag: 'wx', mode: 0o600 });
    if (delta && (await readFileSession(basePath)).contentHash !== delta.contentHash) throw staleBase();
    if (await isActive(agents, targetId, typeof agents?.list === 'function')) return skippedActive(id);
    signal?.throwIfAborted();
    await fs.rename(tmp, target);
  } finally { await fs.unlink(tmp).catch(() => {}); }
  await attach(workspaceRegistry, localCwd, targetId, targetWorkspace.title);
  if (!protectedFlags?.(targetId)) await flags(workspaceRegistry, targetId, payload, targetId === id ? local : undefined);
  if (onImported) await onImported(targetId, sessionFacts(remote.header, remote.events));
  return { status, id, targetId, localCwd };
}
