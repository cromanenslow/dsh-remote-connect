// Run with the Node runtime used by DSH: node --test test/native-management.test.js
// Set DSH_INSTALL_DIR if the npm-installed `dsh` is not on PATH.
//
// Native acceptance for lib/session-management.js against the REAL installed
// DSH (0.3.0-rc.4): a real Cordis Context mounts the real workspace registry
// (@deepseek-ai/dsh-workspace) over the real JSONL session persistence and
// the real JSON storage domain, all inside a throwaway home under tmpdir.
// The single session is simulated fixture data written through the real
// persistence handle (default zstd compression); no real profile config, no
// real conversation, no network and no UI are involved. The agents service
// is the one deliberate seam: an empty live list mirrors a real AgentRegistry
// with no live agents, and the active-block cases push { id } entries, which
// is the real Agent handle shape (readonly id: SessionId). The workspace
// registry is never mocked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createSessionManagement } from '../lib/session-management.js';
import { projectKey, encodeSegment } from '../lib/paths.js';

const { env } = process;
const cliName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
const cli = (env.PATH || '').split(path.delimiter).filter(Boolean)
  .map(folder => path.join(folder, cliName)).find(existsSync);
const installDir = env.DSH_INSTALL_DIR || (cli && process.platform !== 'win32'
  ? path.dirname(path.dirname(await realpath(cli))) : undefined);
assert.ok(installDir, 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package directory');
const requireDSH = createRequire(path.join(installDir, 'package.json'));
const dshVersion = requireDSH('@deepseek-ai/dsh/package.json').version;
assert.ok(dshVersion.startsWith('0.3.0-rc.4'),
  `native acceptance is pinned to DSH 0.3.0-rc.4, found ${dshVersion} at ${installDir}`);
const native = name => import(pathToFileURL(requireDSH.resolve(`@deepseek-ai/${name}`)).href);
const { Context } = await native('cordis');
const { SESSION_FORMAT_VERSION } = await native('dsh-session');
const { createSystemMessage, createUserMessage } = await native('dsh-llm/message');

const id = 'native-management-fixture';
const wsTitle = '原生验收工作区';
const sessionTitle = '原生验收标题';
const allowed = () => {};
const action = (row, name) => ({ id, action: name, revision: row.revision });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function turnEvents(createdAt) {
  let seq = 0, time = createdAt;
  const event = (type, data, extras) => ({ type, seq: seq++, time: time++, data, ...extras });
  return [
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    event('system/message', { turn: 1, step: 1, message: createSystemMessage('Fixture system prompt') },
      { surfaceOp: 'append' }),
    event('user/message', createUserMessage({
      content: [{ type: 'text', text: 'fixture prompt' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' }),
    event('session/title', { title: sessionTitle, messageSeqs: [], source: { kind: 'user' } }),
    event('step/end', { turn: 1, step: 1 }),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}

async function fixture(t) {
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(tmp, 'dsh-native-management-'));
  const home = path.join(root, 'home');
  const cwd = path.join(home, 'workspace');
  const mgmtDir = path.join(home, 'state', 'dsh-cross-sync');
  await mkdir(cwd, { recursive: true });
  const disposed = new Set();
  const f = {
    root, home, cwd, mgmtDir, disposed,
    activeList: [], viaGet: false,
    ctx: undefined, registry: undefined, persistence: undefined, ws: undefined, manager: undefined,
  };
  // Real Agent handle shape: { readonly id: SessionId }. Empty list is the
  // real empty-AgentRegistry case; viaGet exercises agents.get() alone.
  f.agents = {
    list: () => f.activeList,
    get: sid => f.activeList.find(agent => agent.id === sid) ?? (f.viaGet ? { id: sid } : undefined),
  };
  f.boot = async () => {
    const ctx = new Context();
    f.ctx = ctx;
    // Same minimal native composition the workspace README prescribes.
    for (const [name, config] of [
      ['session-store'],
      ['session-persistence-jsonl', { root: path.join(home, 'sessions') }],
      ['storage'],
      ['storage-json', { root: path.join(home, 'storages') }],
      ['storage-domain', { backend: 'json' }],
      ['workspace'],
    ]) {
      const mod = await native(`dsh-${name}`);
      await ctx.plugin(mod.default || mod, config || {});
    }
    assert.ok(ctx.workspaceRegistry, 'native workspace registry was not mounted');
    assert.ok(ctx.sessionPersistence, 'native JSONL session persistence was not mounted');
    f.registry = ctx.workspaceRegistry;
    f.persistence = ctx.sessionPersistence;
  };
  f.newManager = () => createSessionManagement({
    dir: mgmtDir,
    getOptions: () => ({ dshHome: home, workspaceRegistry: f.registry, agents: f.agents }),
  });
  f.readNativeLog = () => readNativeLog(f);
  f.restart = async () => {
    await f.ctx.fiber.dispose();
    disposed.add(f.ctx);
    await f.boot();
    f.manager = f.newManager();
    await f.manager.init();
    f.ws = f.registry.list()[0];
  };
  t.after(async () => {
    if (f.ctx && !disposed.has(f.ctx)) await f.ctx.fiber.dispose();
    assert.equal(path.dirname(root), tmp);
    assert.match(path.basename(root), /^dsh-native-management-/);
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });

  await f.boot();
  // Write the simulated session through the REAL persistence handle, so the
  // on-disk log is exactly what rc.4 produces (default zstd frames).
  const createdAt = Date.now();
  const events = turnEvents(createdAt);
  const handle = await f.persistence.create({
    id, cwd, version: SESSION_FORMAT_VERSION, createdAt, isSeeded: false, delegationDepth: 0,
  });
  try { await handle.append(events); } finally { await handle.close(); }
  f.events = events;
  f.logFile = path.join(home, 'sessions', projectKey(cwd), encodeSegment(id), 'session.v4.jsonl.zstd');
  assert.ok(existsSync(f.logFile), `real persistence log missing at ${f.logFile}`);
  f.bytes = await readFile(f.logFile);
  assert.deepEqual([...f.bytes.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd],
    'expected a real zstd-framed rc.4 session log');
  f.original = await f.readNativeLog();
  t.diagnostic(`DSH ${dshVersion} log=${f.logFile} bytes=${f.bytes.length} sha256=${digest(f.bytes)}`);

  // Real registry membership + pin, validated against the stored header.
  f.ws = await f.registry.create(cwd, wsTitle);
  assert.equal(f.ws.path, await realpath(cwd));
  assert.equal(await f.ws.status(), 'ok');
  await f.ws.attachSession(id);
  await f.registry.pinSession(id);
  assert.deepEqual([...f.ws.sessionIds], [id]);
  assert.deepEqual(f.ws.getSessionHeaders().map(header => header.id), [id]);

  f.manager = f.newManager();
  await f.manager.init();
  return f;
}

async function readNativeLog(f) {
  const handle = await f.persistence.open(id, 'read');
  try {
    const result = await handle.read(0);
    return {
      header: JSON.parse(JSON.stringify(handle.header)),
      events: JSON.parse(JSON.stringify(result.events)),
    };
  } finally { await handle.close(); }
}

async function assertLogIntact(f) {
  assert.deepEqual(await readFile(f.logFile), f.bytes, 'management operations must never rewrite the original log');
  const now = await readNativeLog(f);
  assert.deepEqual(now.events, f.original.events, 'persisted events changed');
  assert.equal(now.header.cwd, f.original.header.cwd);
  assert.equal(now.header.id, id);
}

test('real registry: pinned member lists natively; archive drops the pin, unarchive keeps membership, log intact', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  // Synchronous native projection: list() without await, real entity getters.
  assert.ok(Array.isArray(f.registry.list()));
  const snapshots = await f.persistence.list();
  assert.deepEqual(snapshots.map(s => s.header.id), [id]);
  assert.equal(snapshots[0].header.cwd, f.original.header.cwd);

  const [row] = await f.manager.list();
  assert.deepEqual(row, {
    id, title: sessionTitle, workspace: wsTitle, lastEventTime: f.events.at(-1).time,
    eventCount: f.events.length, archived: false, pinned: true, active: false,
    trashed: false, revision: row.revision,
  });
  assert.match(row.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.manager.list(), [row], 'revision must be stable across reads');

  // Illegal transition from the current native state is a conflict.
  await assert.rejects(f.manager.apply(action(row, 'unarchive'), allowed), { statusCode: 409 });

  const archived = await f.manager.apply(action(row, 'archive'), allowed);
  assert.deepEqual(
    { archived: archived.archived, pinned: archived.pinned, trashed: archived.trashed },
    { archived: true, pinned: false, trashed: false },
    'real archiveSession drops the pin in the same durable write');
  assert.deepEqual([...f.registry.archivedSessionIds], [id]);
  assert.deepEqual([...f.registry.pinnedSessionIds], []);
  assert.deepEqual([...f.ws.sessionIds], [id], 'archive must not detach workspace membership');
  await assertLogIntact(f);

  // The pre-archive revision is now stale.
  await assert.rejects(f.manager.apply({ id, action: 'trash', revision: row.revision }, allowed), { statusCode: 409 });

  const restored = await f.manager.apply(action(archived, 'unarchive'), allowed);
  assert.equal(restored.archived, false);
  assert.equal(restored.pinned, false, 'unarchive does not resurrect the dropped pin');
  assert.deepEqual([...f.registry.archivedSessionIds], []);
  assert.deepEqual([...f.ws.sessionIds], [id]);
  await assertLogIntact(f);
});

test('trash hides the session from its workspace, survives a full restart, and restore brings pin+membership back; log intact', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const [row] = await f.manager.list();
  assert.equal(row.pinned && !row.archived && !row.trashed, true);

  const trashed = await f.manager.apply(action(row, 'trash'), allowed);
  assert.deepEqual(
    { archived: trashed.archived, pinned: trashed.pinned, trashed: trashed.trashed },
    { archived: true, pinned: false, trashed: true });
  assert.deepEqual([...f.ws.sessionIds], [], 'trashed session leaves the workspace projection');
  assert.deepEqual([...f.registry.archivedSessionIds], [id]);
  assert.deepEqual(f.manager.blockedIds(), [id]);
  assert.equal(f.manager.blocked(id), true);
  // The management journal references the REAL workspace id and fingerprint,
  // and leaks neither the title nor the cwd.
  const journal = JSON.parse(await readFile(path.join(f.mgmtDir, 'session-management.json'), 'utf8'));
  assert.equal(journal.data.entries[0].trash.workspace, f.ws.id);
  assert.match(journal.data.entries[0].trash.fingerprint, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(journal), /原生验收|workspace.*home/);
  assert.equal((await f.manager.list())[0].workspace, wsTitle,
    'saved workspace id keeps the native title visible while trashed');
  await assert.rejects(f.manager.apply(action(trashed, 'unarchive'), allowed), { statusCode: 409 },
    'a trashed session cannot be unarchived directly');
  await assertLogIntact(f);

  // Full restart: fresh Cordis Context, same temp home. Both the storage
  // domain (workspace/pin/archive sets) and the management journal reload.
  const wsId = f.ws.id;
  await f.restart();
  assert.equal(f.ws.id, wsId, 'workspace identity is durable across restart');
  assert.deepEqual([...f.ws.sessionIds], [], 'detach is durable across restart');
  assert.deepEqual([...f.registry.archivedSessionIds], [id]);
  assert.deepEqual([...f.registry.pinnedSessionIds], []);
  assert.deepEqual(f.manager.blockedIds(), [id]);
  assert.deepEqual(await f.manager.list(), [trashed], 'trashed row and revision survive restart');
  await assertLogIntact(f);

  const restored = await f.manager.apply(action(trashed, 'restore'), allowed);
  assert.deepEqual(
    { archived: restored.archived, pinned: restored.pinned, trashed: restored.trashed },
    { archived: false, pinned: true, trashed: false },
    'restore returns the session to its pre-trash pinned, unarchived state');
  assert.deepEqual([...f.ws.sessionIds], [id], 'restore reattaches to the real workspace');
  assert.deepEqual([...f.registry.pinnedSessionIds], [id]);
  assert.deepEqual(f.manager.blockedIds(), []);
  assert.equal(f.manager.protectedFlags(id), true);
  await assertLogIntact(f);

  // A session archived (native flag) before trashing restores as archived.
  const archivedRow = await f.manager.apply(action(restored, 'archive'), allowed);
  const trashedArchived = await f.manager.apply(action(archivedRow, 'trash'), allowed);
  assert.equal(trashedArchived.trashed && trashedArchived.archived, true);
  const restoredArchived = await f.manager.apply(action(trashedArchived, 'restore'), allowed);
  assert.deepEqual(
    { archived: restoredArchived.archived, pinned: restoredArchived.pinned, trashed: restoredArchived.trashed },
    { archived: true, pinned: false, trashed: false });
  assert.deepEqual([...f.ws.sessionIds], [id]);
  const finalRow = await f.manager.apply(action(restoredArchived, 'unarchive'), allowed);
  assert.equal(finalRow.archived, false);
  await assertLogIntact(f);
});

test('an active agent blocks archive/trash via list() and via get(); a revoked check cancels with full rollback; log intact', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const [row] = await f.manager.list();

  f.activeList = [{ id }];
  assert.equal((await f.manager.list())[0].active, true);
  await assert.rejects(f.manager.apply(action(row, 'archive'), allowed), { statusCode: 409 });
  await assert.rejects(f.manager.apply(action(row, 'trash'), allowed), { statusCode: 409 });
  f.activeList = [];
  f.viaGet = true;
  assert.equal((await f.manager.list())[0].active, true, 'agents.get() alone marks the row active');
  await assert.rejects(f.manager.apply(action(row, 'trash'), allowed), { statusCode: 409 });
  f.viaGet = false;
  assert.equal((await f.manager.list())[0].active, false);
  assert.deepEqual([...f.registry.pinnedSessionIds], [id]);
  assert.deepEqual([...f.registry.archivedSessionIds], []);
  assert.deepEqual([...f.ws.sessionIds], [id]);
  await assertLogIntact(f);

  // Cancellation: the authorization check is revoked after the real archive
  // step lands. The transaction must roll the real registry back to the
  // exact pre-trash row — pin restored, membership intact, no journal entry.
  const revoked = () => {
    if (f.registry.archivedSessionIds.includes(id)) throw new Error('revoked-marker-private');
  };
  await assert.rejects(f.manager.apply(action(row, 'trash'), revoked),
    e => e.statusCode === 409 && !e.message.includes('revoked-marker'),
    'revocation surfaces as a sanitized conflict, never the private error');
  assert.deepEqual(await f.manager.list(), [row]);
  assert.deepEqual([...f.registry.pinnedSessionIds], [id]);
  assert.deepEqual([...f.registry.archivedSessionIds], []);
  assert.deepEqual([...f.ws.sessionIds], [id]);
  assert.equal(f.manager.protectedFlags(id), false);
  await assertLogIntact(f);
});

test('restart preserves a native archive made through the management module', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const [row] = await f.manager.list();
  const archived = await f.manager.apply(action(row, 'archive'), allowed);
  assert.equal(archived.archived, true);

  await f.restart();
  assert.deepEqual([...f.registry.archivedSessionIds], [id], 'archive set reloads from the storage domain');
  assert.deepEqual([...f.registry.pinnedSessionIds], []);
  assert.deepEqual([...f.ws.sessionIds], [id], 'membership survives an archive+restart');
  assert.deepEqual(await f.manager.list(), [archived]);
  await assertLogIntact(f);

  const restored = await f.manager.apply(action(archived, 'unarchive'), allowed);
  assert.equal(restored.archived, false);
  await assertLogIntact(f);
});
