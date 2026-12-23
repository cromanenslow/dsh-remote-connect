import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createSessionManagement } from '../lib/session-management.js';
import { projectKey } from '../lib/paths.js';

const id = 'sample-session-001';
const input = (row, action) => ({ id, action, revision: row.revision });
const check = () => {};
async function fixture(t, zipped = false) {
  const temp = mkdtempDisposableSync(path.join(os.tmpdir(), 'mock-dsh-management-'));
  t.after(() => temp.remove());
  const home = temp.path, cwd = path.join(home, 'private-location');
  const dir = path.join(home, 'state'), folder = path.join(home, 'sessions', projectKey(cwd), id);
  await mkdir(folder, { recursive: true });
  await mkdir(cwd);
  const file = path.join(folder, 'session.v4.jsonl' + (zipped ? '.zstd' : ''));
  const events = [
    { type: 'session', version: 4, id, cwd, createdAt: 88 },
    { type: 'user/message', time: 100, data: { content: 'private-message' } },
    { type: 'session/title', time: 110, data: { source: { kind: 'fallback' }, title: 'private-message' } },
    { type: 'session/title', time: 123, data: { source: { kind: 'user' }, title: '自定义标题' } },
  ];
  const write = () => {
    const lines = events.map(event => Buffer.from(`${JSON.stringify(event)}\n`));
    return writeFile(file, Buffer.concat(zipped ? lines.map(line => zstdCompressSync(line)) : lines));
  };
  await write();
  const calls = [], active = [];
  const agents = { list: () => active, get: () => undefined };
  const ws = { id: 'project', path: cwd, title: '项目', sessionIds: [id],
    async attachSession(key) { calls.push('attach'); this.sessionIds = [key]; },
    async detachSession(key) { calls.push('detach'); this.sessionIds = this.sessionIds.filter(k => k !== key); } };
  const registry = { list: () => [ws], archivedSessionIds: [], pinnedSessionIds: [id],
    async archiveSession(key, options) {
      assert.equal(options, undefined); calls.push('archive'); this.archivedSessionIds = [key]; this.pinnedSessionIds = [];
    },
    async unarchiveSession() { calls.push('unarchive'); this.archivedSessionIds = []; },
    async pinSession(key) { calls.push('pin'); this.pinnedSessionIds = [key]; } };
  const create = () => createSessionManagement({ dir, getOptions: () => ({ dshHome: home, workspaceRegistry: registry, agents }) });
  const manager = create();
  await manager.init();
  return { manager, create, agents, active, ws, registry, events, write, calls, file, home, state: path.join(dir, 'session-management.json') };
}

test('v4 multi-frame metadata is private and stable; never expose fallback preview or paths', async t => {
  const { manager, events, write, ws } = await fixture(t, true);
  const [row] = await manager.list();
  assert.deepEqual([row], await manager.list());
  assert.match(row.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(row, { id, title: '自定义标题', workspace: '项目', lastEventTime: 123, eventCount: 3,
    archived: false, pinned: true, active: false, trashed: false, revision: row.revision });
  events.pop(); ws.title = '/private-location'; await write();
  assert.equal((await manager.list())[0].title, id.slice(-12));
  assert.doesNotMatch(JSON.stringify(await manager.list()), /private/);
});

test('subagents and side sessions are excluded; only explicitly idle loaded agents can proceed', async t => {
  const { manager, events, write, active, agents } = await fixture(t);
  const [row] = await manager.list();
  for (const origin of ['subagent', 'side']) {
    events[0].origin = origin; await write();
    assert.deepEqual(await manager.list(), []);
    await assert.rejects(manager.apply(input(row, 'archive'), check), { statusCode: 409 });
  }
  delete events[0].origin; await write();
  active.push({ id, status: 'running' }); agents.get = () => active[0];
  assert.equal((await manager.list())[0].active, true);
  active[0].status = 'idle';
  assert.deepEqual(await manager.list(), [row]);
  assert.equal((await manager.apply(input(row, 'archive'), check)).archived, true);
});

test('trash survives restart, restores native pin and membership, never changes log', async t => {
  const { manager, create, calls, file, state, ws } = await fixture(t, true);
  const bytes = await readFile(file);
  const [row] = await manager.list();
  const trashed = await manager.apply(input(row, 'trash'), check);
  assert.equal(trashed.archived && trashed.trashed && !trashed.pinned, true);
  assert.deepEqual(ws.sessionIds, []);
  assert.doesNotMatch(await readFile(state, 'utf8'), /private|自定义标题/);
  const fresh = create(); await fresh.init();
  assert.deepEqual(fresh.blockedIds(), [id]); assert.equal(fresh.blocked(id), true);
  assert.deepEqual(await fresh.list(), [trashed]);
  await assert.rejects(fresh.apply(input(trashed, 'unarchive'), check), { statusCode: 409 });
  const restored = await fresh.apply(input(trashed, 'restore'), check);
  assert.deepEqual(calls, ['archive', 'detach', 'attach', 'unarchive', 'pin']);
  assert.equal(restored.pinned && !restored.archived && !restored.trashed, true);
  assert.deepEqual(ws.sessionIds, [id]); assert.deepEqual(fresh.blockedIds(), []);
  assert.equal(fresh.protectedFlags(id), true); assert.notEqual(restored.revision, row.revision);
  assert.deepEqual(await readFile(file), bytes);
});

test('native workspace anchor restores the original slot without reordering peers', async t => {
  const { manager, ws } = await fixture(t);
  ws.sessionIds = ['first', id, 'last'];
  ws.attachSession = async key => ws.sessionIds.unshift(key);
  ws.insertSessionBefore = async (key, before) => {
    assert.equal(key, id); assert.equal(before, 'last');
    ws.sessionIds = ws.sessionIds.filter(k => k !== key);
    ws.sessionIds.splice(ws.sessionIds.indexOf(before), 0, key);
  };
  const [row] = await manager.list();
  const trash = await manager.apply(input(row, 'trash'), check);
  assert.deepEqual(ws.sessionIds, ['first', 'last']);
  await manager.apply(input(trash, 'restore'), check);
  assert.deepEqual(ws.sessionIds, ['first', id, 'last']);
});

test('native archive/unarchive and previously archived trash preserve intended flags', async t => {
  const { manager, calls } = await fixture(t);
  const [row] = await manager.list();
  const a = await manager.apply(input(row, 'archive'), check);
  assert.equal(a.archived, true); assert.equal(a.pinned, false); assert.equal(manager.protectedFlags(id), true);
  assert.equal(manager.blocked(id), false);
  const b = await manager.apply(input(a, 'trash'), check);
  const c = await manager.apply(input(b, 'restore'), check);
  assert.equal(c.archived, true);
  assert.equal((await manager.apply(input(c, 'unarchive'), check)).archived, false);
  assert.deepEqual(calls, ['archive', 'detach', 'attach', 'unarchive']);
});

test('reject duplicate IDs, changed body with unchanged count/time, flags and active agents', async t => {
  const { manager, active, calls, registry, events, write, home, file } = await fixture(t);
  const [row] = await manager.list();
  const stale = () => assert.rejects(manager.apply(input(row, 'trash'), check), { statusCode: 409 });
  registry.pinnedSessionIds = []; await stale(); registry.pinnedSessionIds = [id];
  active.push({ session: { id } }); await stale(); active.pop();
  events[1].data.content = 'private-changed'; await write(); await stale();
  const [current] = await manager.list();
  const copy = path.join(home, 'sessions', 'another-project', id);
  await mkdir(copy, { recursive: true }); await writeFile(path.join(copy, 'session.v4.jsonl'), await readFile(file));
  await assert.rejects(manager.apply(input(current, 'archive'), check), { statusCode: 409 });
  assert.deepEqual(calls, []);
});

test('readback failure and revoked guard roll back pin/archive; no native error leakage', async t => {
  const { manager, ws, calls, registry } = await fixture(t);
  const [row] = await manager.list();
  ws.detachSession = async () => {};
  await assert.rejects(manager.apply(input(row, 'trash'), check), { statusCode: 409 });
  assert.deepEqual(await manager.list(), [row]);
  assert.deepEqual(calls, ['archive', 'unarchive', 'pin']);
  assert.equal(manager.protectedFlags(id), false);
  await assert.rejects(manager.apply(input(row, 'trash'), () => { if (registry.archivedSessionIds.length) throw Error('/private'); }),
    e => e.statusCode === 409 && !e.message.includes('private'));
  assert.deepEqual(await manager.list(), [row]);
});

test('unrecoverable rollback, interrupted journal and corrupt state fail closed', async t => {
  const { manager, create, registry, ws, state } = await fixture(t);
  const [row] = await manager.list();
  ws.detachSession = async () => { throw Error('private'); };
  registry.unarchiveSession = async () => { throw Error('private'); };
  await assert.rejects(manager.apply(input(row, 'trash'), check), { statusCode: 503 });
  assert.equal(manager.blocked(id), true);
  for (const corrupt of [false, true]) {
    if (corrupt) await writeFile(state, '{}');
    const failed = create(); await assert.rejects(failed.init(), { statusCode: 503 });
    assert.equal(failed.blocked(id), true); assert.equal(failed.protectedFlags(id), true);
    assert.throws(() => failed.blockedIds(), { statusCode: 503 });
    await assert.rejects(failed.list(), { statusCode: 503 });
  }
});
