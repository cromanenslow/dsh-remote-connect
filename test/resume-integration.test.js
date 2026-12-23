// Node 24: node --test test/resume-integration.test.js
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Socket } from 'node:dgram';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { projectKey, encodeSegment } from '../lib/paths.js';
import { CHUNK_BYTES } from '../lib/session-chunks.js';
import { scanLocalSessions } from '../lib/sessions-sync.js';
import { createSyncEngine } from '../lib/sync-engine.js';

const host = '127.0.0.1', id = 'resume-fixture';
const scopes = { sessions: true, models: false, plugins: false, skills: false };
const randomText = (n = 700000) => randomBytes(n).toString('base64');
const pair = 'simulated-pair', legacy = 'simulated-legacy';
const listen = async server => {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
};

function fileStore(home) {
  const fileHostPath = ref => path.join(home, ref.attachmentId.slice(7));
  return { fileHostPath,
    async *readFileStream(ref) {
      try { yield await readFile(fileHostPath(ref)); }
      catch (e) { if (e.code === 'ENOENT') e.code = 'ATTACHMENT_NOT_FOUND'; throw e; }
    },
    async saveFile({ data, name }) {
      const ref = { name, bytes: data.length, attachmentId: `sha256:${createHash('sha256').update(data).digest('hex')}` };
      await writeFile(fileHostPath(ref), data);
      return ref;
    } };
}

async function seed(device, text, time = 2, sessionId = id, attachment) {
  const { cwd, home } = device;
  const dir = path.join(home, 'sessions', projectKey(cwd), encodeSegment(sessionId));
  await mkdir(dir, { recursive: true });
  const header = { type: 'session', version: 4, id: sessionId, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 };
  const content = [{ type: 'text', text }];
  if (attachment) content.push({ type: 'file', attachment });
  const event = { type: 'user/message', seq: 0, time, data: { role: 'user', content }, surfaceOp: 'append' };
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
  const root = await mkdtemp(path.join(parent, 'dsh-resume-test-'));
  const devices = [], wire = [], faults = {}, errors = [];
  // No LAN discovery or OS-selected non-loopback bind, even during startup.
  const bind = Socket.prototype.bind;
  t.mock.method(Socket.prototype, 'bind', function (_port, _host, callback) { return bind.call(this, 0, host, callback); });
  const reservation = createServer();
  const port = await listen(reservation);
  const url = `http://${host}:${port}`;
  // Real HTTP hop: cut the downstream socket either before forwarding a
  // request, or after the upstream engine has actually committed the write.
  const relay = createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, url);
      const route = pathname.slice('/sync/v1/'.length), mode = searchParams.get('chunks');
      const parts = [];
      for await (const data of req) parts.push(data);
      const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
      const offset = mode === 'read' ? Number(searchParams.get('offset')) : body?.offset;
      const row = { route, mode, offset, method: req.method };
      wire.push(row);
      if (offset !== undefined && offset === faults.cut) { row.cut = true; return res.destroy(); }
      const headers = { authorization: req.headers.authorization };
      if (req.headers['x-dsh-known-attachments']) headers['x-dsh-known-attachments'] = req.headers['x-dsh-known-attachments'];
      if (body) headers['content-type'] = 'application/json';
      if (faults.corrupt && mode === 'append' && offset === 0) body.data = (body.data[0] === 'A' ? 'B' : 'A') + body.data.slice(1);
      const upstream = await fetch(url + req.url, { method: req.method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000) });
      const reply = await upstream.json();
      Object.assign(row, { status: upstream.status, next: reply.next, result: reply.result?.status,
        size: body?.size ?? reply.chunk?.size, hash: body?.sha256 ?? reply.chunk?.sha256 });
      if (faults.dropAck && mode === 'append' && row.next === row.size && row.result) return res.destroy();
      if (faults.old && route === 'hello') delete reply.capabilities.sessionChunks;
      if (faults.short && route === 'manifest') {
        const fork = reply.sessions.find(x => x.id.includes('-sync-'));
        fork.contentHash = fork.contentHash.slice(0, 12);
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    } catch (e) { errors.push(e); res.destroy(); }
  });
  t.after(async () => {
    for (const d of devices) d.engine.dispose();
    for (const server of [reservation, relay]) if (server.listening) {
      const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed;
    }
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-resume-test-[a-zA-Z0-9]+$/);
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    assert.deepEqual(errors, []);
  });
  const relayPort = await listen(relay);
  async function device(name, serverEnabled) {
    const home = path.join(root, name), cwd = path.join(home, 'workspace');
    const dir = path.join(home, 'state', 'dsh-cross-sync'), store = fileStore(home);
    await mkdir(dir, { recursive: true }); await mkdir(cwd);
    const config = { deviceId: name, deviceName: name, listenHost: host, listenPort: port, discoveryPort: port,
      serverEnabled, scopes, autoSyncEnabled: false, keepAwake: false, packageUpdates: { mode: 'off' },
      workspaceMappings: [{ key: 'fixture', localPath: cwd }],
      authorizedClients: serverEnabled ? [{ id: 'grant', deviceId: 'left', name: 'left' }] : [],
      peers: serverEnabled ? [] : [{ id: 'peer', deviceId: 'right', name: 'right', url: `http://${host}:${relayPort}`, enabled: true }] };
    await writeFile(path.join(dir, 'config.json'), JSON.stringify(config));
    await writeFile(path.join(dir, 'secrets.json'), JSON.stringify({ serverToken: legacy, clientTokens: { grant: pair }, peerTokens: { peer: pair } }));
    const saved = { DSH_HOME: process.env.DSH_HOME, AGENTS_HOME: process.env.AGENTS_HOME };
    try {
      process.env.DSH_HOME = home; process.env.AGENTS_HOME = path.join(home, 'agents');
      const engine = createSyncEngine({ get: k => k === 'attachments' ? store : undefined }, { tunnelPresent: () => false, tunnelStatus: async () => ({ connected: false, source: null }) });
      const d = { engine, home, cwd, store }; devices.push(d); return d;
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  const left = await device('left', false), right = await device('right', true);
  await new Promise(resolve => reservation.close(resolve));
  await right.engine.start(); await left.engine.start();
  const sync = async (ok = true, dryRun = false) => {
    wire.length = 0;
    const result = await left.engine.syncPeer('peer', { scope: 'sessions', dryRun });
    assert.equal(result.ok, ok, JSON.stringify(result));
    return result;
  };
  return { left, right, sync, faults, wire, url, transfers: () => wire.filter(r => r.route.startsWith('session')) };
}

const chunks = rows => rows.filter(row => row.mode === 'append' || row.mode === 'read');
const sequence = rows => rows.map(row => row.offset / CHUNK_BYTES);
for (const direction of ['push', 'pull']) {
  const push = direction === 'push';
  const ends = f => push ? [f.left, f.right] : [f.right, f.left];
  test(`${direction}: resume from exactly the accepted prefix on the next HTTP round`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    await seed(src, randomText(4 * 1024 * 1024));
    f.faults.cut = 3 * CHUNK_BYTES;
    assert.equal((await f.sync(false)).pending, 1);
    assert.deepEqual(await scan(dst), []);
    const first = chunks(f.wire), accepted = first.filter(r => !r.cut);
    assert.deepEqual(sequence(accepted), [0, 1, 2]);
    assert.deepEqual(sequence(first.filter(r => r.cut)), push ? [3, 3] : [3]);
    delete f.faults.cut;
    const result = await f.sync();
    assert.equal((push ? result.pushed : result.pulled).sessions, 1);
    const rest = chunks(f.wire), all = accepted.concat(rest);
    if (push) assert.equal(f.wire.find(r => r.mode === 'probe').next, 3 * CHUNK_BYTES);
    assert.equal(rest[0].offset, 3 * CHUNK_BYTES);
    assert.ok(all[0].size > 4 * 1024 * 1024);
    assert.match(all[0].hash, /^[a-f0-9]{64}$/);
    assert.ok(all.every(r => r.hash === all[0].hash && r.size === all[0].size && r.status === 200));
    assert.deepEqual(sequence(all), Array.from({ length: Math.ceil(all[0].size / CHUNK_BYTES) }, (_, i) => i));
    assert.equal((await entry(dst)).contentHash, (await entry(src)).contentHash);
    t.diagnostic(`${direction} bytes=${all[0].size} chunks=${all.length} first=${sequence(first)} resumed=${sequence(rest)}`);
  });

  test(`${direction}: replacing a session on the same route invalidates its interrupted generation`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    await seed(src, randomText());
    f.faults.cut = CHUNK_BYTES;
    await f.sync(false);
    const before = chunks(f.wire)[0];
    delete f.faults.cut;
    await seed(src, randomText());
    await f.sync();
    const after = chunks(f.wire)[0];
    assert.equal(after.route, before.route); assert.notEqual(after.hash, before.hash); assert.equal(after.offset, 0);
    assert.equal((await entry(dst)).contentHash, (await entry(src)).contentHash);
  });

  test(`${direction}: missing attachment resumes without rewriting an identical session`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    const data = randomBytes(700000), ref = await src.store.saveFile({ data, name: 'fixture.bin' });
    await seed(src, 'fixture', 2, id, ref); await seed(dst, 'fixture', 2, id, ref);
    f.faults.cut = CHUNK_BYTES;
    await f.sync(false);
    const before = chunks(f.wire)[0];
    delete f.faults.cut;
    await f.sync();
    const after = chunks(f.wire)[0];
    assert.equal(after.size, before.size); assert.equal(after.hash, before.hash); assert.equal(after.offset, CHUNK_BYTES);
    assert.ok(f.transfers().every(r => r.route.startsWith('session-attachment/')));
    assert.deepEqual(await readFile(dst.store.fileHostPath(ref)), data);
    await f.sync(); assert.deepEqual(f.transfers(), []);
  });

  test(`${direction}: legacy hello omits chunks; whole large session still delivered`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    await seed(src, randomText()); f.faults.old = true;
    await f.sync();
    assert.deepEqual(f.transfers().map(r => [r.method, r.mode]), [[push ? 'POST' : 'GET', null]]);
    assert.equal((await entry(src)).contentHash, (await entry(dst)).contentHash);
  });

  test(`${direction}: a verified conflict must not bounce a log back on the next sync`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    await seed(src, randomText(), 3); await seed(dst, 'other branch');
    const original = await entry(dst);
    assert.equal((await f.sync()).forkedSessions, 1);
    assert.equal((await entry(dst)).contentHash, original.contentHash);
    const fork = (await scan(dst)).find(x => x.id !== id);
    assert.ok(fork?.id.endsWith((await entry(src)).contentHash.slice(0, 12)));
    await f.sync();
    const routes = [...new Set(f.transfers().map(r => `${r.method} ${r.route}`))];
    t.diagnostic(`round 2: ${JSON.stringify(routes)} chunks=${chunks(f.wire).length}`);
    await f.sync(); assert.deepEqual(f.transfers(), []);
    assert.deepEqual(routes, []);
  });

  test(`${direction}: a continued fork must still back up in reverse`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    await seed(src, 'source branch', 3); await seed(dst, 'other branch');
    assert.equal((await f.sync()).forkedSessions, 1);
    const fork = (await scan(dst)).find(x => x.id !== id);
    const event = { type: 'user/message', seq: 1, time: 4, data: { role: 'user', content: [{ type: 'text', text: 'continued' }] } };
    await appendFile(fork.filePath, zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)));
    await f.sync();
    assert.ok(f.transfers().some(r => r.route === `session/${fork.id}` && r.method === (push ? 'GET' : 'POST')));
    assert.equal((await entry(src, fork.id)).contentHash, (await entry(dst, fork.id)).contentHash);
  });

  for (const missing of ['fork', 'source']) test(`${direction}: identical conflict events cannot hide a missing ${missing} attachment`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    const data = randomBytes(300000);
    const donor = missing === 'fork' ? src : dst, recipient = donor === src ? dst : src;
    const ref = await donor.store.saveFile({ data, name: 'conflict.bin' });
    await seed(src, 'source branch', 3, id, ref); await seed(dst, 'other branch');
    const name = `${id}-sync-${push ? 'left' : 'right'}-${(await entry(src)).contentHash.slice(0, 12)}`;
    await seed(dst, 'source branch', 3, name, ref);
    await f.sync();
    assert.ok(chunks(f.wire).length > 0);
    assert.deepEqual(await readFile(recipient.store.fileHostPath(ref)), data);
  });

  test(`${direction}: matching conflict name and count with different bytes is not delivery`, async t => {
    const f = await fixture(t), [src, dst] = ends(f);
    await seed(src, 'actual source', 3); await seed(dst, 'other branch');
    const name = `${id}-sync-${push ? 'left' : 'right'}-${(await entry(src)).contentHash.slice(0, 12)}`;
    await seed(dst, 'impostor', 3, name);
    const before = await scan(dst);
    const preview = await f.sync(true, true);
    assert.ok(preview.items.some(x => x.id === id && x.direction === direction));
    await f.sync(false);
    assert.ok(f.transfers().some(r => r.route === `session/${id}`));
    assert.deepEqual(await scan(dst), before);
  });
}

test('lost final ACK: exactly one commit, no second write or replay', async t => {
  const f = await fixture(t);
  await seed(f.left, randomText()); f.faults.dropAck = true;
  await f.sync(false);
  const rows = chunks(f.wire);
  assert.equal(rows.filter(r => r.result).length, 1);
  assert.equal(rows.at(-1).result, 'imported'); assert.equal(rows.at(-1).next, rows.at(-1).size);
  const saved = await entry(f.right), before = await stat(saved.filePath, { bigint: true });
  assert.equal(saved.contentHash, (await entry(f.left)).contentHash);
  delete f.faults.dropAck;
  await f.sync(); assert.deepEqual(f.transfers(), []);
  const after = await stat(saved.filePath, { bigint: true });
  assert.equal(before.ino, after.ino); assert.equal(before.mtimeNs, after.mtimeNs);
});

test('shortened manifest hash is not sufficient proof for a real fork', async t => {
  const f = await fixture(t);
  await seed(f.left, 'new', 3); await seed(f.right, 'old');
  assert.equal((await f.sync()).forkedSessions, 1);
  f.faults.short = true;
  assert.ok((await f.sync(true, true)).items.some(x => x.id === id && x.direction === 'push'));
});

test('whole-envelope verification rejects modified bytes and discards the checkpoint', async t => {
  const f = await fixture(t);
  await seed(f.left, randomText()); f.faults.corrupt = true;
  await f.sync(false); assert.equal(chunks(f.wire).at(-1).status, 422);
  assert.deepEqual(await scan(f.right), []);
  delete f.faults.corrupt; await f.sync();
  assert.equal(f.wire.find(r => r.mode === 'probe').next, 0);
  assert.equal((await entry(f.left)).contentHash, (await entry(f.right)).contentHash);
});

test('chunk routes require paired authorization even for existing snapshots', async t => {
  const f = await fixture(t);
  await seed(f.right, randomText());
  const call = async (query, token, body) => {
    const response = await fetch(`${f.url}/sync/v1/session/${id}?chunks=${query}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(5000), redirect: 'error' });
    return { status: response.status, data: await response.json() };
  };
  const { transfer } = (await call('open', pair)).data;
  const read = hash => `read&sha256=${hash}&offset=0`;
  const changed = transfer.sha256.slice(0, -1) + (transfer.sha256.endsWith('0') ? '1' : '0');
  assert.equal((await call(read(changed), pair)).status, 409);
  const { chunk } = (await call(read(transfer.sha256), pair)).data;
  assert.equal(chunk.offset, 0);
  for (const [query, body] of [['open'], [read(transfer.sha256)], ['probe', transfer], ['append', chunk]]) {
    assert.equal((await call(query, 'invalid-fixture', body)).status, 401);
    assert.equal((await call(query, legacy, body)).status, 403);
  }
  assert.equal((await call('probe', pair, transfer)).data.next, 0);
  assert.equal((await call('append', pair, chunk)).data.next, CHUNK_BYTES);
  assert.equal((await call('probe', pair, { ...transfer, sha256: changed })).data.next, 0);
  assert.equal((await call('probe', pair, transfer)).data.next, CHUNK_BYTES);
  await f.right.engine.updateConfig({ scopes: { ...scopes, sessions: false } });
  assert.equal((await call(read(transfer.sha256), pair)).status, 403);
  assert.equal((await call('append', pair, chunk)).status, 403);
});
