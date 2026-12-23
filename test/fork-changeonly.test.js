// Node 24: node --test test/fork-changeonly.test.js
// Synthetic loopback coverage for change-only rounds: a filtered manifest
// cannot prove a fork copy exists on the peer, so the planner must fetch
// that one candidate summary precisely and still fail closed on any doubt.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Socket } from 'node:dgram';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectKey, encodeSegment } from '../lib/paths.js';
import { scanLocalSessions } from '../lib/sessions-sync.js';
import { createSyncEngine } from '../lib/sync-engine.js';

const host = '127.0.0.1', id = 'resume-fixture';
const scopes = { sessions: true, models: false, plugins: false, skills: false };
const randomText = (n = 700000) => randomBytes(n).toString('base64');
const pair = 'simulated-pair';
const listen = async server => {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
};

function fileStore(home) {
  const fileHostPath = ref => path.join(home, ref.attachmentId.slice(7));
  return { fileHostPath,
    async *readFileStream(ref) { yield await readFile(fileHostPath(ref)); },
    async saveFile({ data, name }) {
      const ref = { name, bytes: data.length, attachmentId: `sha256:${createHash('sha256').update(data).digest('hex')}` };
      await writeFile(fileHostPath(ref), data);
      return ref;
    } };
}

async function seed(device, text, time = 2, sessionId = id) {
  const { cwd, home } = device;
  const dir = path.join(home, 'sessions', projectKey(cwd), encodeSegment(sessionId));
  await mkdir(dir, { recursive: true });
  const header = { type: 'session', version: 4, id: sessionId, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 };
  const event = { type: 'user/message', seq: 0, time, data: { role: 'user', content: [{ type: 'text', text }] }, surfaceOp: 'append' };
  await writeFile(path.join(dir, 'session.v4.jsonl'), `${JSON.stringify(header)}\n${JSON.stringify(event)}\n`);
}
const scan = async device => (await scanLocalSessions({ dshHome: device.home })).sessions;
async function entry(device, key = id) {
  const rows = (await scan(device)).filter(x => x.id === key);
  assert.equal(rows.length, 1, key);
  return rows[0];
}

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(path.join(parent, 'dsh-forkco-test-'));
  const devices = [], wire = [], errors = [], handlers = {};
  const bind = Socket.prototype.bind;
  t.mock.method(Socket.prototype, 'bind', function (_port, _host, callback) { return bind.call(this, 0, host, callback); });
  const reservation = createServer();
  const port = await listen(reservation);
  const url = `http://${host}:${port}`;
  const relay = createServer(async (req, res) => {
    try {
      const { pathname, search } = new URL(req.url, url);
      const route = pathname.slice('/sync/v1/'.length);
      const parts = [];
      for await (const data of req) parts.push(data);
      const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
      wire.push({ route, method: req.method, search });
      const headers = { authorization: req.headers.authorization };
      if (body) headers['content-type'] = 'application/json';
      const upstream = await fetch(url + req.url, { method: req.method, headers,
        body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(10000) });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
    } catch (e) { errors.push(e); res.destroy(); }
  });
  t.after(async () => {
    for (const d of devices) d.engine.dispose();
    for (const server of [reservation, relay]) if (server.listening) {
      const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed;
    }
    assert.match(path.basename(root), /^dsh-forkco-test-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    assert.deepEqual(errors, []);
  });
  const relayPort = await listen(relay);
  async function device(name, serverEnabled) {
    const home = path.join(root, name), cwd = path.join(home, 'workspace');
    const dir = path.join(home, 'state', 'dsh-cross-sync'), store = fileStore(home);
    await mkdir(dir, { recursive: true }); await mkdir(cwd);
    const config = { deviceId: name, deviceName: name, listenHost: host, listenPort: port, discoveryPort: port,
      serverEnabled, scopes, autoSyncEnabled: serverEnabled ? false : true, autoSyncIntervalMinutes: 60,
      keepAwake: false, packageUpdates: { mode: 'off' },
      workspaceMappings: [{ key: 'fixture', localPath: cwd }],
      authorizedClients: serverEnabled ? [{ id: 'grant', deviceId: 'left', name: 'left' }] : [],
      peers: serverEnabled ? [] : [{ id: 'peer', deviceId: 'right', name: 'right', url: `http://${host}:${relayPort}`, enabled: true }] };
    await writeFile(path.join(dir, 'config.json'), JSON.stringify(config));
    await writeFile(path.join(dir, 'secrets.json'), JSON.stringify({ serverToken: 'simulated-legacy', clientTokens: { grant: pair }, peerTokens: { peer: pair } }));
    const saved = { DSH_HOME: process.env.DSH_HOME, AGENTS_HOME: process.env.AGENTS_HOME };
    try {
      process.env.DSH_HOME = home; process.env.AGENTS_HOME = path.join(home, 'agents');
      const ctx = { get: k => k === 'attachments' ? store : undefined,
        on: (event, fn) => { handlers[event] = fn; } };
      const engine = createSyncEngine(ctx, { tunnelPresent: () => false,
        tunnelStatus: async () => ({ connected: false, source: null }), changeDelayMs: 10 });
      const d = { engine, home, cwd, store, historyFile: path.join(dir, 'history.json') };
      devices.push(d); return d;
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  const left = await device('left', false), right = await device('right', true);
  await new Promise(resolve => reservation.close(resolve));
  await right.engine.start(); await left.engine.start();
  const sync = async () => {
    wire.length = 0;
    const result = await left.engine.syncPeer('peer', { scope: 'sessions' });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  async function changeRound(sessionId) {
    const since = Date.now();
    wire.length = 0;
    assert.equal(typeof handlers['session/event'], 'function', 'change handler registered');
    handlers['session/event']({ id: sessionId }, { type: 'turn/end' });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        const history = JSON.parse(await readFile(left.historyFile, 'utf8'));
        const record = history.find(r => r.changedOnly && r.scope === 'sessions' && r.finishedAt >= since);
        if (record) return record;
      } catch { /* history not written yet */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(`no change-only record; wire=${JSON.stringify(wire)}`);
  }
  const sessionRoutes = () => wire.filter(r => r.route.startsWith('session'));
  const manifestRoutes = () => wire.filter(r => r.route === 'manifest');
  return { left, right, sync, wire, changeRound, sessionRoutes, manifestRoutes };
}

test('change-only: verified fork is fetched precisely and the log is not resent', async t => {
  const f = await fixture(t);
  await seed(f.left, randomText(), 3); await seed(f.right, 'other branch');
  assert.equal((await f.sync()).forkedSessions, 1);
  const fork = (await scan(f.right)).find(x => x.id !== id);
  assert.ok(fork);
  const rightOriginal = await entry(f.right);
  const record = await f.changeRound(id);
  assert.equal(record.verifiedForks, 1, JSON.stringify(record));
  assert.deepEqual(f.sessionRoutes(), []);
  assert.ok(f.manifestRoutes().length >= 2, JSON.stringify(f.manifestRoutes()));
  assert.ok(f.manifestRoutes().some(r => r.search.includes(`id=${fork.id}`)), JSON.stringify(f.wire));
  assert.equal((await entry(f.right)).contentHash, rightOriginal.contentHash);
  assert.equal((await entry(f.right, fork.id)).contentHash, fork.contentHash);
});

test('change-only: edited original breaks equivalence and syncs normally', async t => {
  const f = await fixture(t);
  await seed(f.left, randomText(), 3); await seed(f.right, 'other branch');
  assert.equal((await f.sync()).forkedSessions, 1);
  const firstFork = (await scan(f.right)).find(x => x.id !== id);
  await f.changeRound(id);
  assert.deepEqual(f.sessionRoutes(), []);
  const leftEntry = await entry(f.left);
  const event = { type: 'user/message', seq: 1, time: 9, data: { role: 'user', content: [{ type: 'text', text: 'edited after fork' }] } };
  await appendFile(leftEntry.filePath, `${JSON.stringify(event)}\n`);
  const record = await f.changeRound(id);
  assert.ok(f.sessionRoutes().some(r => r.route === `session/${id}`), JSON.stringify(f.wire));
  assert.notEqual(record.verifiedForks, 1);
  const forks = (await scan(f.right)).filter(x => x.id.startsWith(`${id}-sync-`) && x.id !== firstFork.id);
  assert.equal(forks.length, 1);
  assert.equal(forks[0].eventCount, (await entry(f.left)).eventCount);
});

test('change-only: impostor fork from precise fetch does not suppress the push', async t => {
  const f = await fixture(t);
  await seed(f.left, 'actual source', 3); await seed(f.right, 'other branch');
  const name = `${id}-sync-left-${(await entry(f.left)).contentHash.slice(0, 12)}`;
  await seed(f.right, 'impostor', 3, name);
  const record = await f.changeRound(id);
  assert.ok(f.manifestRoutes().some(r => r.search.includes(`id=${name}`)), JSON.stringify(f.wire));
  assert.ok(f.sessionRoutes().some(r => r.route === `session/${id}`), JSON.stringify(f.wire));
  assert.notEqual(record.verifiedForks, 1);
});
