import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Socket } from 'node:dgram';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectKey } from '../lib/paths.js';
import { sessionAttachmentRefs } from '../lib/session-attachments.js';
import { createSyncEngine } from '../lib/sync-engine.js';

const loopback = '127.0.0.1';
const token = () => `dshs_${randomBytes(16).toString('hex')}`;
const id = 'shared-session';
const secret = 'TEST-ONLY-PRIVATE-MESSAGE';
const bytes = Buffer.from('TEST-ONLY-PRIVATE-FILE');
const attachment = { name: 'private.txt', bytes: bytes.length,
  attachmentId: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
const message = JSON.stringify({ type: 'user/message', seq: 0, time: 1001, surfaceOp: 'append',
  data: { role: 'user', content: [{ type: 'text', text: secret }, { type: 'file', attachment }] } });
const [key] = sessionAttachmentRefs([message]).keys();
const logRoute = `session/${id}`, fileRoute = `session-attachment/${id}/${key}`;
const peerId = 'to-M6', clientId = 'from-M4', deviceId = 'M6';

function metadataOnly(value) {
  const text = JSON.stringify(value);
  for (const marker of [secret, attachment.name, attachment.attachmentId, bytes.toString('base64'), 'dataBase64']) {
    assert.ok(!text.includes(marker), 'Management must not expose message or attachment content');
  }
}

async function fixture(t) {
  const tmp = await realpath(tmpdir()), root = await mkdtemp(path.join(tmp, 'dsh-management-test-'));
  const m4 = { name: 'M4' }, m6 = { name: 'M6' }, devices = [m4, m6];
  const env = ['DSH_HOME', 'AGENTS_HOME', 'HOME'].map(k => [k, process.env[k]]);
  t.after(async () => {
    for (const d of devices) {
      d.engine?.dispose();
      if (d.reservation?.listening) d.reservation.close();
    }
    for (const [k, v] of env) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    assert.equal(await realpath(root), root);
    assert.equal(path.dirname(root), tmp);
    assert.match(path.basename(root), /^dsh-management-test-[A-Za-z0-9]+$/);
    await rm(root, { recursive: true, maxRetries: 3 });
  });
  process.env.HOME = root;
  // The engine normally binds UDP discovery to all interfaces, even with a loopback HTTP host.
  const bind = Socket.prototype.bind;
  t.mock.method(Socket.prototype, 'bind', function (_port, _host, done) {
    return bind.call(this, 0, loopback, done);
  });
  for (const d of devices) {
    d.reservation = createServer().listen(0, loopback);
    await once(d.reservation, 'listening');
    d.port = d.reservation.address().port;
    d.url = `http://${loopback}:${d.port}`;
    d.incoming = token(); d.server = token();
  }
  const send = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = new URL(url);
    assert.ok(devices.some(d => d.url === u.origin), 'Only isolated test ports may be contacted');
    const res = await send(url, { ...init, redirect: 'error' });
    if (u.pathname === '/sync/v1/session-management') {
      metadataOnly(await res.clone().json());
      requests.push({ url, init, status: res.status });
    }
    return res;
  });
  for (const d of devices) {
    const other = d === m4 ? m6 : m4;
    const home = path.join(root, d.name), cwd = path.join(home, 'project');
    const state = path.join(home, 'state', 'dsh-cross-sync'), storage = path.join(home, 'storages');
    const dir = path.join(home, 'sessions', projectKey(cwd), id);
    for (const p of [cwd, dir, state, storage]) await mkdir(p, { recursive: true });
    d.file = path.join(dir, 'session.v4.jsonl');
    const header = { type: 'session', version: 4, id, cwd, createdAt: 1000, isSeeded: false, delegationDepth: 0 };
    const end = { type: 'turn/end', seq: 1, time: 1002, data: { turn: 1, reason: { kind: 'completed' } } };
    await writeFile(d.file, [JSON.stringify(header), message, JSON.stringify(end), ''].join('\n'));
    const asset = path.join(home, attachment.name);
    await writeFile(asset, bytes);
    const ws = d.ws = { id: 'project', isDefault: true, path: cwd, title: 'Project', sessionIds: [id],
      async attachSession(s) { if (!this.sessionIds.includes(s)) this.sessionIds.push(s); },
      async detachSession(s) { this.sessionIds = this.sessionIds.filter(x => x !== s); } };
    const persist = () => writeFile(path.join(storage, 'workspace.json'), JSON.stringify({ global: {
      archivedSessionIds: registry.archivedSessionIds, pinnedSessionIds: registry.pinnedSessionIds } }));
    const registry = d.registry = { list: () => [ws], get: k => k === ws.id ? ws : undefined,
      resolveByPath: p => p === cwd ? ws : undefined, archivedSessionIds: [], pinnedSessionIds: [],
      async archiveSession(s) { this.archivedSessionIds = [s]; this.pinnedSessionIds = []; await persist(); },
      async unarchiveSession(s) { this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== s); await persist(); },
      async pinSession(s) { this.pinnedSessionIds = [s]; await persist(); },
      async unpinSession() { this.pinnedSessionIds = []; await persist(); } };
    await persist();
    const peers = [], authorizedClients = [], peerTokens = {}, clientTokens = {};
    function pair(name, incoming, options = {}) {
      const common = { deviceId: name, name, url: other.url, mailPair: randomUUID() };
      authorizedClients.push({ ...common, id: `from-${name}`, createdAt: 1, lastConnectedAt: 1, ...options.client });
      clientTokens[`from-${name}`] = incoming;
      if (options.oneWay) return;
      peers.push({ ...common, id: `to-${name}`, enabled: true });
      peerTokens[`to-${name}`] = options.outgoing ?? token();
    }
    pair(other.name, d.incoming, { outgoing: other.incoming });
    if (d === m6) {
      pair('legacy', 'legacy-password');
      pair('single', token(), { oneWay: true });
      pair('bootstrap', token(), { client: { bootstrap: { nodeId: 'fixture' } } });
      const reused = token();
      pair('shared1', reused); pair('shared2', reused);
    }
    await writeFile(path.join(state, 'config.json'), JSON.stringify({ deviceId: d.name, deviceName: d.name,
      serverEnabled: true, listenHost: loopback, listenPort: d.port, discoveryPort: d.port, autoSyncEnabled: false,
      scopes: { sessions: true, skills: false, models: false, plugins: false }, peers, authorizedClients }));
    let record = { kind: 'grant', payload: { serverToken: d.server, peerTokens, clientTokens } };
    const active = { session: { id, header } };
    const services = { workspaceRegistry: registry,
      agents: { get: s => d.active && s === id ? active : undefined, list: () => d.active ? [active] : [] },
      attachments: { fileHostPath: () => asset, async *readFileStream() { yield await readFile(asset); } },
      credentials: { async modifyRecord(k, fn) { assert.equal(k, 'dsh-cross-sync/tokens'); return record = await fn(record); } } };
    d.start = async () => {
      d.engine?.dispose();
      process.env.DSH_HOME = home; process.env.AGENTS_HOME = path.join(home, 'agents');
      d.engine = createSyncEngine({ get: k => services[k] }, { tunnelStatus: async () => ({}), tunnelPresent: () => false });
      await d.engine.start();
      const { server } = await d.engine.getState();
      assert.equal(server.running, true, server.error);
      assert.equal(server.host, loopback);
    };
    d.request = async (route, body, credential = d.incoming) => {
      const res = await fetch(`${d.url}/sync/v1/${route}`, { method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const value = await res.json();
      if (!res.ok) metadataOnly(value);
      return { status: res.status, value };
    };
    await new Promise(resolve => d.reservation.close(resolve));
    await d.start();
  }
  const manage = (action, args = {}) => m4.engine.manageSessions({ peerId, deviceId, action, ...args });
  const access = enabled => m6.engine.setSessionAccess({ clientId, enabled });
  async function checked(action = 'list', args) {
    const result = await manage(action, args);
    metadataOnly(result);
    assert.equal(result.ok, true); assert.equal(result.deviceId, deviceId);
    if (action === 'list') assert.equal(result.rows.length, 1);
    const row = action === 'list' ? result.rows[0] : result.row;
    assert.deepEqual(Object.keys(row).sort(), ['active', 'archived', 'eventCount', 'id', 'lastEventTime', 'pinned', 'revision', 'title', 'trashed', 'workspace']);
    assert.equal(row.id, id); assert.ok(row.revision);
    return row;
  }
  return { m4, m6, manage, access, checked, requests };
}

const writeArgs = row => ({ id, confirm: id, revision: row.revision });

test('only explicit duplex management grants work; legacy, shared, scoped and revoked credentials cannot manage', async t => {
  const { m4, m6, access, manage, checked, requests } = await fixture(t);
  const clients = async () => (await m6.engine.getState()).authorizedClients;
  const client = async () => (await clients()).find(c => c.id === clientId);
  assert.equal((await client()).managementEligible, true);
  assert.equal((await client()).canManage, false);
  await assert.rejects(manage('list'));
  for (const c of await clients()) if (c.id !== clientId) {
    assert.equal(c.managementEligible, false, c.id);
    await assert.rejects(m6.engine.setSessionAccess({ clientId: c.id, enabled: true }));
  }
  await access(true);
  assert.equal((await client()).canManage, true);
  const { capabilities } = (await m6.request('hello')).value;
  assert.equal(capabilities.sessionManagement, 1); assert.equal(capabilities.manageAllowed, true);
  for (const credential of [m6.server, 'legacy-password', m6.incoming]) {
    const reply = await m6.request('session-management', { deviceId, sourceDeviceId: 'M4', action: 'list' }, credential);
    assert.ok(reply.status >= 400 && reply.status < 500);
  }
  await assert.rejects(manage('list', { deviceId: 'M4' }));
  await assert.rejects(m6.engine.manageSessions({ peerId: 'to-M4', deviceId: 'M4', action: 'list' }));
  const row = await checked();
  assert.equal(row.eventCount, 2); assert.equal(row.lastEventTime, 1002);
  const sent = requests.at(-1);
  assert.equal(sent.status, 200);
  const replay = await fetch(sent.url, sent.init);
  assert.ok(replay.status >= 400 && replay.status < 500);
  await access(false);
  assert.equal((await client()).canManage, false);
  assert.notEqual((await m6.request('hello')).value.capabilities.manageAllowed, true);
  await assert.rejects(manage('list'));
  await assert.rejects(manage('trash', writeArgs(row)));
  assert.deepEqual(m6.ws.sessionIds, [id]); assert.deepEqual(m4.ws.sessionIds, [id]);
});

test('confirmed writes reject stale revisions and active sessions, archive and unarchive only on M6', async t => {
  const { m4, m6, access, manage, checked } = await fixture(t);
  await access(true);
  const row = await checked();
  assert.equal(row.archived, false); assert.equal(row.trashed, false);
  for (const confirm of [undefined, true, 'wrong']) await assert.rejects(manage('archive', { ...writeArgs(row), confirm }));
  await assert.rejects(manage('trash', { id, confirm: id }));
  m6.active = true;
  const busy = await checked(); assert.equal(busy.active, true);
  for (const action of ['archive', 'trash']) await assert.rejects(manage(action, writeArgs(busy)));
  m6.active = false;
  assert.deepEqual(m6.ws.sessionIds, [id]); assert.deepEqual(m6.registry.archivedSessionIds, []);
  const archived = await checked('archive', writeArgs(await checked()));
  assert.equal(archived.archived, true); assert.notEqual(archived.revision, row.revision);
  assert.deepEqual(m6.registry.archivedSessionIds, [id]); assert.deepEqual(m4.registry.archivedSessionIds, []);
  await assert.rejects(manage('trash', writeArgs(row)));
  const restored = await checked('unarchive', writeArgs(archived));
  assert.equal(restored.archived, false); assert.deepEqual(m6.registry.archivedSessionIds, []);
});

test('M6 trash survives restart and both sync directions, blocks ordinary log/file transfers, restores original bytes', async t => {
  const { m4, m6, access, checked } = await fixture(t);
  await access(true);
  const original = await readFile(m6.file);
  const file = await m6.request(fileRoute);
  assert.equal(file.status, 200); assert.equal(file.value.attachment.dataBase64, bytes.toString('base64'));
  assert.equal((await m6.request(`${logRoute}?attachments=true`)).status, 200);
  const trashed = await checked('trash', writeArgs(await checked()));
  assert.equal(trashed.trashed, true);
  assert.deepEqual(m6.ws.sessionIds, []); assert.deepEqual(m4.ws.sessionIds, [id]);
  assert.deepEqual(await readFile(m6.file), original);
  // The other device now has a newer valid log. A reimport would be visible even without a registry update.
  await appendFile(m4.file, JSON.stringify({ type: 'turn/end', seq: 2, time: 1003, data: { turn: 2 } }) + '\n');
  const newer = await readFile(m4.file);
  const log = await m4.request(`${logRoute}?attachments=true`);
  assert.equal(log.status, 200); assert.equal(log.value.session.eventCount, 3);
  for (const restart of [false, true]) {
    if (restart) await m6.start();
    assert.equal((await checked()).trashed, true);
    for (const [route, body] of [[logRoute, { session: log.value.session }], [fileRoute, { attachment: file.value.attachment }]]) {
      const query = route === logRoute ? '?attachments=true&' : '?';
      for (const result of [await m6.request(route), await m6.request(`${route}${query}chunks=open`), await m6.request(route, body)]) {
        assert.equal(result.status, 404, route);
      }
    }
    for (const [d, peer] of [[m4, peerId], [m6, 'to-M4']]) {
      const result = await d.engine.syncPeer(peer, { scope: 'sessions' });
      assert.equal(result.ok, true, result.error);
      assert.equal((await checked()).trashed, true);
      assert.deepEqual(m6.ws.sessionIds, []); assert.deepEqual(m4.ws.sessionIds, [id]);
      assert.deepEqual(await readFile(m6.file), original); assert.deepEqual(await readFile(m4.file), newer);
    }
  }
  assert.equal((await checked('restore', writeArgs(await checked()))).trashed, false);
  assert.deepEqual(m6.ws.sessionIds, [id]); assert.deepEqual(await readFile(m6.file), original);
  assert.equal((await m6.request(`${logRoute}?attachments=true`)).value.session.eventCount, 2);
  assert.equal((await m6.request(fileRoute)).value.attachment.dataBase64, bytes.toString('base64'));
});
