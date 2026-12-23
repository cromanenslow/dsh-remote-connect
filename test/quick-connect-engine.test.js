// 双引擎快速连接黑盒验收（quick-connect）：
// 隔离 HOME（每台 tmp 子目录）、纯模拟 Tailscale（tunnelStatus/bootstrapIdentity
// 注入）、测试端口（预留后释放，serverEnabled=false 不监听）、内存凭据桩；
// 全局 fetch 被桩拦截，真实网络/设备/会话零触达。流量只走
// quickConnect.request(ip, body) -> 本地 testInviteInbound(合成 POST req)。
//
// 契约（并行开发中，联调以此为准）：
// - pickDevices() -> { devices: [{ id, name, os, ip }] }（opaque id）
// - invitations() -> { incoming: [{ id, name, ip, expiresAt }], outgoing: [...] }
// - invite({ action: 'invite'|'accept'|'decline'|'cancel', id }) -> { ok, id, invitations }
//   invite 用 pickDevices 的 opaque id；accept/decline 用 invitations.incoming 的 id；
//   cancel 用 invitations.outgoing 的 id。
// - screenEntry({ peerId, deviceId }) -> { ok: true, deviceId, url }
// - 仅注入 quickConnect 时 engine.testInviteInbound(req) 才进入邀请处理。
//
// 注意：接口就绪前本文件应红在「quick-connect 方法缺失」，而非夹具崩溃。
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createSyncEngine } from '../lib/sync-engine.js';

const M4 = { label: 'M4', ip: '100.101.102.101', dns: 'm4-lab.tail12345.ts.net', nodeId: 'nM4LabNode0001', deviceId: 'm4-device-id-0001', os: 'macOS' };
const M6 = { label: 'M6', ip: '100.101.102.103', dns: 'm6-lab.tail12345.ts.net', nodeId: 'nM6LabNode0002', deviceId: 'm6-device-id-0002', os: 'macOS' };
const EXISTING = { name: 'ExistingBox', ip: '100.101.102.110', dns: 'existingbox.tail12345.ts.net', nodeId: 'nExistingBox0003', deviceId: 'existing-device-0003', peerId: 'existing-peer-0003', clientId: 'existing-client-0003', os: 'macOS' };
const STRANGER = { ip: '100.101.102.199', nodeId: 'nStranger0009' };
const NODE_IDS = [M4.nodeId, M6.nodeId, EXISTING.nodeId];

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

const normalizeIp = (value) => (typeof value === 'string' ? value.replace(/^::ffff:/i, '') : value);
const peerRowOf = (dev) => ({ name: dev.label, os: dev.os, ip: dev.ip, dnsName: dev.dns, nodeId: dev.nodeId });
const statusOf = (dev, rows) => ({
  state: 'connected', connected: true, running: true, installed: true, source: 'cli',
  selfIp: dev.ip, selfDnsName: dev.dns, selfNodeId: dev.nodeId,
  onlinePeers: [...rows], onlinePeerIps: rows.map((row) => row.ip),
});

// 带 socket 的异步可读合成 POST req（readJsonBody 可直接消费）。
function syntheticReq({ localIp, remoteIp, body }) {
  const payload = Buffer.from(JSON.stringify(body ?? {}));
  const req = Readable.from([payload]);
  req.method = 'POST';
  req.url = '/sync/v1/pair/invite'; // the only route sync-engine serves
  req.headers = { 'content-type': 'application/json', 'content-length': String(payload.length) };
  req.socket = {
    localAddress: localIp, localPort: 38420,
    remoteAddress: remoteIp, remotePort: 49152, remoteFamily: 'IPv4',
  };
  return req;
}

function credentialStore() {
  const records = new Map();
  return {
    records,
    async modifyRecord(key, update) {
      assert.equal(key, 'dsh-cross-sync/tokens');
      const result = await update(records.get(key));
      records.set(key, result);
      return result;
    },
    async readRecord(key) { return records.get(key); },
    async describeRecord() { return { configured: false }; },
    tokens() {
      const record = records.get('dsh-cross-sync/tokens');
      const payload = record?.kind === 'grant' ? record.payload : record;
      if (!payload || typeof payload !== 'object') return [];
      return [payload.serverToken, ...Object.values(payload.peerTokens ?? {}), ...Object.values(payload.clientTokens ?? {})]
        .filter((value) => typeof value === 'string' && value.length >= 8);
    },
  };
}

async function fixture(t, { ready = true, withQuickConnect = true, loseReplies = [] } = {}) {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-quick-connect-'));
  const savedEnv = ['DSH_HOME', 'AGENTS_HOME', 'HOME'].map((key) => [key, process.env[key]]);
  const captured = []; // { from, toIp, body } —— wire 报文留痕（泄漏检查/重放素材）
  const fetchCalls = [];
  const routeByIp = new Map(); // ip -> side

  const deliver = (targetSide, { fromIp, body }) => targetSide.engine.testInviteInbound(
    syntheticReq({ localIp: targetSide.dev.ip, remoteIp: fromIp, body }),
  );

  async function makeSide(dev, other, rows, { peers = [], clients = [] } = {}) {
    const home = path.join(root, dev.label);
    const stateDir = path.join(home, 'state', 'dsh-cross-sync');
    await fs.mkdir(stateDir, { recursive: true });
    const port = await freePort();
    const discoveryPort = await freePort();
    await fs.writeFile(path.join(stateDir, 'config.json'), JSON.stringify({
      deviceId: dev.deviceId, deviceName: dev.label,
      serverEnabled: false, autoSyncEnabled: false,
      listenHost: '127.0.0.1', listenPort: port, discoveryPort,
      scopes: { sessions: true, skills: true, models: true, plugins: false },
      peers, authorizedClients: clients,
    }));
    const creds = credentialStore();
    const identityByRemote = new Map([
      [other.ip, { nodeId: other.nodeId, publisherNodeId: dev.nodeId }],
      [EXISTING.ip, { nodeId: EXISTING.nodeId, publisherNodeId: dev.nodeId }],
    ]);
    const side = { dev, other, home, stateDir, port, creds, rows, engine: null, identityOverride: null };
    const options = {
      tunnelStatus: async () => statusOf(dev, side.rows),
      tunnelPresent: () => true,
      bootstrapIdentity: async (req) => side.identityOverride
        ?? identityByRemote.get(normalizeIp(req?.socket?.remoteAddress)) ?? null,
      mailFetch: async () => { throw new Error('quick-connect test: mail network disabled'); },
      intervalMs: 60_000,
    };
    if (withQuickConnect) {
      options.quickConnect = {
        ready: () => ready,
        request: async (ip, body) => {
          const bareIp = normalizeIp(String(ip).match(/\d{1,3}(?:\.\d{1,3}){3}/)?.[0] ?? ip);
          try { captured.push({ from: dev.label, toIp: bareIp, body: structuredClone(body ?? {}) }); }
          catch { captured.push({ from: dev.label, toIp: bareIp, body }); }
          const target = routeByIp.get(bareIp);
          assert.ok(target?.engine, `quick-connect request routed to unmocked ip ${ip}`);
          const reply = await deliver(target, { fromIp: dev.ip, body });
          if (loseReplies.includes(body.kind)) throw Object.assign(new Error('Simulated disconnect after delivery'),{statusCode:502});
          return reply;
        },
      };
    }
    process.env.DSH_HOME = home;
    process.env.AGENTS_HOME = path.join(home, 'agents');
    process.env.HOME = root;
    side.engine = createSyncEngine({ get: (key) => (key === 'credentials' ? creds : undefined) }, options);
    await side.engine.start();
    routeByIp.set(dev.ip, side);
    return side;
  }

  const existingPeer = {
    id: EXISTING.peerId, deviceId: EXISTING.deviceId, name: EXISTING.name,
    url: `http://${EXISTING.ip}:38420`, enabled: true,
  };
  const existingClient = {
    id: EXISTING.clientId, deviceId: EXISTING.deviceId, name: EXISTING.name,
    url: `http://${EXISTING.ip}:38420`, createdAt: 1, lastConnectedAt: 1,
  };
  const m4Rows = [
    peerRowOf(M6),
    { name: EXISTING.name, os: EXISTING.os, ip: EXISTING.ip, dnsName: EXISTING.dns, nodeId: EXISTING.nodeId },
    { name: 'Phone', os: 'iOS', ip: '100.101.102.109', dnsName: 'phone.tail12345.ts.net', nodeId: 'nPhone0004' },
    peerRowOf(M4),
  ];
  const m4 = await makeSide(M4, M6, m4Rows, { peers: [existingPeer], clients: [existingClient] });
  const m6 = await makeSide(M6, M4, [peerRowOf(M4)]);

  t.after(async () => {
    m4.engine?.dispose();
    m6.engine?.dispose();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-quick-connect-/);
    await fs.rm(root, { recursive: true, force: true });
  });

  // 真网络闸门：任何 fetch 都记账并失败（对端流量只能走注入的 quickConnect.request）。
  t.mock.method(globalThis, 'fetch', async (...args) => {
    fetchCalls.push(args);
    throw new Error('quick-connect test: real network disabled');
  });

  const wireSecrets = () => {
    const found = new Set();
    const walk = (value, key = '') => {
      if (Array.isArray(value)) value.forEach((item) => walk(item, key));
      else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k);
      else if (typeof value === 'string' && value.length >= 8
        && /nonce|token|secret|challenge|pairing|credential/i.test(key)) found.add(value);
    };
    captured.forEach((entry) => walk(entry.body));
    return [...found];
  };

  return {
    root, m4, m6, captured, fetchCalls, deliver,
    allSecrets: () => [...NODE_IDS, ...m4.creds.tokens(), ...m6.creds.tokens(), ...wireSecrets()],
  };
}

async function outcome(fn) {
  try { return { value: await fn() }; } catch (error) { return { error }; }
}

function assertCallFailed(result, label) {
  if (result.error) {
    assert.equal(typeof result.error?.message, 'string', label);
    assert.ok(result.error.message.length > 0, label);
    return;
  }
  assert.equal(result.value?.ok, false, `${label}: expected failure, got ${JSON.stringify(result.value)}`);
}

function assertNoSecrets(f, value, label, extra = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of [...f.allSecrets(), ...extra]) {
    if (typeof secret === 'string' && secret.length >= 8) {
      assert.ok(!text.includes(secret), `${label} leaked a secret (${secret.slice(0, 4)}…)`);
    }
  }
  assert.doesNotMatch(text, /dshs_[a-f0-9]{32}/, `${label} leaked a dshs token`);
}

const stateOf = (side) => side.engine.getState();
const peersOf = async (side) => (await stateOf(side)).peers;
const clientsOf = async (side) => (await stateOf(side)).authorizedClients;
const scopesOf = async (side) => (await stateOf(side)).config.scopes;
const peerForDevice = async (side, deviceId) => (await peersOf(side)).find((row) => row.deviceId === deviceId);

function assertPeerUrl(row, ip, label) {
  assert.ok(row, `${label}: peer row missing`);
  const url = new URL(row.url);
  assert.equal(url.hostname, ip, `${label}: peer must use the real Tailscale IP`);
  assert.equal(url.port, '38420', `${label}: peer must use port 38420`);
}

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`${label}: condition never became true`);
}

test('隔离夹具：双引擎在假 Tailscale 与测试端口下启动，不监听、不写明文密钥、不触网', async (t) => {
  const f = await fixture(t);
  for (const side of [f.m4, f.m6]) {
    const state = await stateOf(side);
    assert.equal(state.ok, true);
    assert.equal(state.server.enabled, false, 'serverEnabled=false 不得监听');
    assert.equal(state.server.running, false);
    assert.equal(state.server.port, side.port, 'config 只能是预留的测试端口');
    assert.notEqual(state.server.port, 38420, '不得占用真实同步端口');
    assert.equal(state.tailscale.connected, true);
    assert.equal(state.tailscale.selfIp, side.dev.ip);
    await assert.rejects(fs.stat(path.join(side.stateDir, 'secrets.json')), { code: 'ENOENT' },
      '凭据只进内存桩，不得落盘明文 secrets.json');
  }
  assert.deepEqual(f.fetchCalls, [], '夹具启动阶段不得发出任何 fetch');
});

test('M4 点击 M6：邀请可见、同意前无配对与权限、同意后以真实 TS IP:38420 双向配对', async (t) => {
  const f = await fixture(t);
  const { m4, m6 } = f;

  // —— 配对前：列表含 M6（opaque id 稳定、不含真 nodeId/dns/token），已配对的 ExistingBox 不在列
  const picks1 = await m4.engine.pickDevices();
  const picks2 = await m4.engine.pickDevices();
  assert.deepEqual(Object.keys(picks1.devices[0]).sort(), ['id', 'ip', 'name', 'os']);
  assert.deepEqual(picks1.devices.map((d) => d.name), ['M6']);
  const picked = picks1.devices[0];
  assert.equal(picked.ip, M6.ip);
  assert.equal(picked.os, M6.os);
  assert.equal(typeof picked.id, 'string');
  assert.ok(picked.id.length >= 8);
  assert.notEqual(picked.id, M6.nodeId);
  assert.notEqual(picked.id, M6.deviceId);
  assert.equal(picks2.devices[0].id, picked.id, 'pick id 必须稳定');
  assertNoSecrets(f, picks1, 'pickDevices', [M6.dns, M6.deviceId]);
  assert.deepEqual((await m6.engine.pickDevices()).devices.map((d) => d.name), ['M4']);

  const scopesBefore = { m4: await scopesOf(m4), m6: await scopesOf(m6) };
  const existingBefore = await peerForDevice(m4, EXISTING.deviceId);

  // —— M4 发邀请；M6 的 incoming 出现，形状/过期时间正确
  const sent = await m4.engine.invite({ action: 'invite', id: picked.id });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(typeof sent.id, 'string');
  assert.ok(sent.id.length >= 8);
  assertNoSecrets(f, sent, 'invite(invite)');
  const m4Inv = await m4.engine.invitations();
  assert.deepEqual(m4Inv.incoming, []);
  assert.equal(m4Inv.outgoing.length, 1);
  assert.equal(m4Inv.outgoing[0].id, sent.id);
  assertNoSecrets(f, m4Inv, 'm4.invitations');

  const incoming = await waitFor(async () => {
    const inv = await m6.engine.invitations();
    return inv.incoming.length === 1 ? inv.incoming[0] : null;
  }, 'M6 incoming invitation');
  assert.equal(incoming.name, 'M4');
  assert.equal(incoming.ip, M4.ip);
  const expiresAt = typeof incoming.expiresAt === 'string' ? Date.parse(incoming.expiresAt) : incoming.expiresAt;
  assert.ok(Number.isFinite(expiresAt) && expiresAt > Date.now() && expiresAt < Date.now() + 30 * 60_000,
    `expiresAt 不在合理窗内: ${incoming.expiresAt}`);
  assert.notEqual(incoming.id, M4.deviceId);
  assertNoSecrets(f, incoming, 'm6 incoming entry', [M4.dns, M4.deviceId]);

  // —— 同意前：双方无任何配对行/授权行，屏幕入口不可用，范围未变
  assert.equal(await peerForDevice(m4, M6.deviceId), undefined);
  assert.equal(await peerForDevice(m6, M4.deviceId), undefined);
  assert.equal((await clientsOf(m4)).some((row) => row.deviceId === M6.deviceId), false);
  assert.equal((await clientsOf(m6)).some((row) => row.deviceId === M4.deviceId), false);
  assertCallFailed(await outcome(() => m4.engine.screenEntry({ peerId: 'missing-peer', deviceId: M6.deviceId })),
    'screenEntry before pairing');
  assert.deepEqual(await scopesOf(m4), scopesBefore.m4);
  assert.deepEqual(await scopesOf(m6), scopesBefore.m6);

  // 邀请方不能自封同意；不存在的邀请 id 不能同意
  assertCallFailed(await outcome(() => m4.engine.invite({ action: 'accept', id: sent.id })), 'inviter self-accept');
  assertCallFailed(await outcome(() => m6.engine.invite({ action: 'accept', id: 'inv_missing' })), 'accept unknown id');
  assert.equal(await peerForDevice(m6, M4.deviceId), undefined);

  // —— M6 同意
  const accepted = await m6.engine.invite({ action: 'accept', id: incoming.id });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(typeof accepted.id, 'string');
  assertNoSecrets(f, accepted, 'invite(accept)');
  assert.deepEqual(accepted.invitations?.incoming, []);
  assert.deepEqual((await m6.engine.invitations()).incoming, []);
  assert.deepEqual((await m4.engine.invitations()).outgoing, [], '同意后 outgoing 必须消费掉');

  // —— 同意后：双端成对、真实 TS IP:38420、既有配对不变、范围与管理授权不变
  const m4Peer = await peerForDevice(m4, M6.deviceId);
  const m6Peer = await peerForDevice(m6, M4.deviceId);
  assertPeerUrl(m4Peer, M6.ip, 'M4->M6');
  assertPeerUrl(m6Peer, M4.ip, 'M6->M4');
  assert.equal(m4Peer.enabled, true);
  assert.equal(m6Peer.enabled, true);
  assert.equal((await clientsOf(m4)).some((row) => row.deviceId === M6.deviceId), true);
  assert.equal((await clientsOf(m6)).some((row) => row.deviceId === M4.deviceId), true);
  assert.equal((await clientsOf(m4)).find((row) => row.deviceId === M6.deviceId).canManage, false,
    '配对本身不得授予会话管理');
  assert.equal((await clientsOf(m6)).find((row) => row.deviceId === M4.deviceId).canManage, false);
  assert.deepEqual(await scopesOf(m4), scopesBefore.m4, 'M4 内容范围不得被配对改动');
  assert.deepEqual(await scopesOf(m6), scopesBefore.m6, 'M6 内容范围不得被配对改动');

  const existingAfter = await peerForDevice(m4, EXISTING.deviceId);
  assert.equal(existingAfter.id, existingBefore.id, '既有配对不得被移动/替换');
  assert.equal(existingAfter.url, existingBefore.url);
  assert.equal(existingAfter.deviceId, existingBefore.deviceId);
  assert.equal((await peersOf(m4)).length, 2, 'M4 只能新增 M6 一条配对');

  // —— 不允许再次同意（双端、同一条已消费邀请）
  assertCallFailed(await outcome(() => m6.engine.invite({ action: 'accept', id: incoming.id })), 'double accept');
  assertCallFailed(await outcome(() => m4.engine.invite({ action: 'accept', id: sent.id })), 'accept consumed invite');

  // —— 屏幕入口可用（双向），且点选列表不再包含对方
  for (const [side, peerRow, dev] of [[m4, m4Peer, M6], [m6, m6Peer, M4]]) {
    const entry = await side.engine.screenEntry({ peerId: peerRow.id, deviceId: peerRow.deviceId });
    assert.equal(entry.ok, true, JSON.stringify(entry));
    assert.equal(entry.deviceId, dev.deviceId);
    const url = new URL(entry.url);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, dev.dns);
    assert.equal(url.port, '7443');
    assertNoSecrets(f, entry, `screenEntry(${side.dev.label})`, [dev.nodeId]);
  }
  assert.deepEqual((await m4.engine.pickDevices()).devices.map((d) => d.name), [], 'M6 已配对后不得再出现在点选列表');
  assert.deepEqual((await m6.engine.pickDevices()).devices.map((d) => d.name), [], 'M4 已配对后不得再出现在点选列表');
  assert.deepEqual(f.fetchCalls, [], '快速连接全程不得走真实 fetch');
});

test('两台模拟机已写配对但 finish 与 verify 均丢回应：撤销新配对、清理两端令牌，不碰旧授权', async t => {
  const f = await fixture(t,{loseReplies:['finish','verify']});
  const {m4,m6}=f;
  const before = [m4.creds.tokens(),m6.creds.tokens()];
  const old=await peerForDevice(m4,EXISTING.deviceId);
  const [pick]=(await m4.engine.pickDevices()).devices;
  const {id} = await m4.engine.invite({action:'invite',id:pick.id});
  await assert.rejects(m6.engine.invite({action:'accept',id}));
  assert.ok(f.captured.some(c=>c.body.kind==='abort'));
  assert.ok(!(await peerForDevice(m4,M6.deviceId)));
  assert.ok(!(await peerForDevice(m6,M4.deviceId)));
  assert.deepEqual(await peerForDevice(m4,EXISTING.deviceId),old);
  assert.deepEqual([m4.creds.tokens(),m6.creds.tokens()],before);
  assert.equal(f.fetchCalls.length,0);
});

test('取消与拒绝：cancel / decline 都清邀请、不配对，事后 accept 均失效', async (t) => {
  const f = await fixture(t);
  const { m4, m6 } = f;
  const picked = (await m4.engine.pickDevices()).devices.find((d) => d.name === 'M6');
  assert.ok(picked, 'M6 must be pickable');

  const first = await m4.engine.invite({ action: 'invite', id: picked.id });
  assert.equal(first.ok, true, JSON.stringify(first));
  const firstIncoming = (await m6.engine.invitations()).incoming[0];
  assert.ok(firstIncoming);
  const cancelled = await m4.engine.invite({ action: 'cancel', id: first.id });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.deepEqual((await m4.engine.invitations()).outgoing, []);
  assert.deepEqual((await m6.engine.invitations()).incoming, [], 'cancel 必须撤掉对端 incoming');
  assertCallFailed(await outcome(() => m6.engine.invite({ action: 'accept', id: firstIncoming.id })), 'accept after cancel');
  assert.equal(await peerForDevice(m4, M6.deviceId), undefined);
  assert.equal(await peerForDevice(m6, M4.deviceId), undefined);

  // cancel 后可重新邀请；这次由被邀请方 decline
  const second = await m4.engine.invite({ action: 'invite', id: picked.id });
  assert.equal(second.ok, true, JSON.stringify(second));
  const secondIncoming = await waitFor(async () => (await m6.engine.invitations()).incoming[0] ?? null, 'second incoming');
  const declined = await m6.engine.invite({ action: 'decline', id: secondIncoming.id });
  assert.equal(declined.ok, true, JSON.stringify(declined));
  assert.deepEqual((await m6.engine.invitations()).incoming, []);
  assert.deepEqual((await m4.engine.invitations()).outgoing, [], 'decline 必须清掉邀请方 outgoing');
  assertCallFailed(await outcome(() => m6.engine.invite({ action: 'accept', id: secondIncoming.id })), 'accept after decline');
  assertCallFailed(await outcome(() => m4.engine.invite({ action: 'accept', id: second.id })), 'inviter accept after decline');
  assert.equal(await peerForDevice(m4, M6.deviceId), undefined);
  assert.equal(await peerForDevice(m6, M4.deviceId), undefined);
  assert.deepEqual(f.fetchCalls, []);
});

test('错 IP 与过期/旧载荷合成：伪造来源、过期重放、空体、自回环都不建邀请', async (t) => {
  const f = await fixture(t);
  const { m4, m6 } = f;
  const picked = (await m4.engine.pickDevices()).devices.find((d) => d.name === 'M6');
  const sent = await m4.engine.invite({ action: 'invite', id: picked.id });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const wireBody = f.captured.at(-1)?.body;
  assert.ok(wireBody && typeof wireBody === 'object', '必须捕获真实邀请报文供重放素材');
  const incoming = (await m6.engine.invitations()).incoming[0];
  assert.ok(incoming);
  assert.equal((await m6.engine.invite({ action: 'decline', id: incoming.id })).ok, true);

  const assertStillUnpaired = async (label) => {
    assert.deepEqual((await m6.engine.invitations()).incoming, [], `${label}: 不得新建 incoming`);
    assert.equal(await peerForDevice(m6, M4.deviceId), undefined, `${label}: 不得配对`);
  };

  // 来源 IP 被伪造：socket.remoteAddress 与报文宣称 IP 不一致（身份桩返回陌生节点）
  m6.identityOverride = { nodeId: STRANGER.nodeId, publisherNodeId: M6.nodeId };
  await outcome(() => f.deliver(m6, { fromIp: STRANGER.ip, body: wireBody }));
  m6.identityOverride = null;
  await assertStillUnpaired('spoofed source ip');

  // 过期重放：同一报文在 decline 后重放，且把报文里的过期字段改到过去
  const expiredBody = structuredClone(wireBody);
  const expireNow = (value, key = '') => {
    if (Array.isArray(value)) value.forEach((item) => expireNow(item, key));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) expireNow(v, k);
    else if (/expir/i.test(key)) {
      value = typeof value === 'number' ? Date.now() - 60_000 : new Date(Date.now() - 60_000).toISOString();
    }
  };
  expireNow(expiredBody);
  await outcome(() => f.deliver(m6, { fromIp: M4.ip, body: expiredBody }));
  await assertStillUnpaired('expired replay');

  // 旧端载荷：空体不得建邀请、不得崩引擎
  await outcome(() => f.deliver(m6, { fromIp: M4.ip, body: {} }));
  await assertStillUnpaired('empty legacy body');

  // 自回环：来源是自己也不得建邀请
  await outcome(() => f.deliver(m6, { fromIp: M6.ip, body: wireBody }));
  await assertStillUnpaired('self echo');
  assert.deepEqual(f.fetchCalls, []);
});

test('陈旧列表与无效选择：bogus id、真 nodeId/deviceId/IP、设备离线时 invite 失败且不发报文', async (t) => {
  const f = await fixture(t);
  const { m4, m6 } = f;
  const picked = (await m4.engine.pickDevices()).devices.find((d) => d.name === 'M6');
  assert.ok(picked);
  const sentBefore = f.captured.length;

  for (const badId of [`dp_${'0'.repeat(32)}`, M6.nodeId, M6.deviceId, M6.ip, '']) {
    assertCallFailed(await outcome(() => m4.engine.invite({ action: 'invite', id: badId })), `invite bad id ${badId}`);
  }
  assert.equal(f.captured.length, sentBefore, '无效 id 不得发出任何 quickConnect 请求');
  // 严格 action 形状：只许 {action,id}，多字段不得发出报文
  assertCallFailed(await outcome(() => m4.engine.invite({ action: 'invite', id: picked.id, extra: 1 })), 'invite extra field');
  assert.equal(f.captured.length, sentBefore, '额外字段不得发出任何 quickConnect 请求');
  assert.deepEqual((await m6.engine.invitations()).incoming, []);

  // 列表陈旧：M6 从 M4 的状态里消失（离线）后，旧 pick id 必须失败
  const index = m4.rows.findIndex((row) => row.ip === M6.ip);
  assert.ok(index >= 0);
  const [removed] = m4.rows.splice(index, 1);
  assertCallFailed(await outcome(() => m4.engine.invite({ action: 'invite', id: picked.id })), 'invite stale pick');
  assert.equal(f.captured.length, sentBefore, '陈旧选择不得发报文');
  assert.deepEqual((await m6.engine.invitations()).incoming, []);

  // 状态恢复后同一 pick id 可用（证明失败原因是陈旧而非 id 本身），随即 decline 收尾
  m4.rows.splice(index, 0, removed);
  const sent = await m4.engine.invite({ action: 'invite', id: picked.id });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const incoming = (await m6.engine.invitations()).incoming[0];
  assert.ok(incoming);
  assert.equal((await m6.engine.invite({ action: 'decline', id: incoming.id })).ok, true);
  assert.deepEqual(f.fetchCalls, []);
});

test('ready=false（旧端不可用）时邀请被拒绝且无状态变化', async (t) => {
  const f = await fixture(t, { ready: false });
  const { m4, m6 } = f;
  const picks = await outcome(() => m4.engine.pickDevices());
  const pickId = picks.value?.devices?.find((d) => d.name === 'M6')?.id ?? 'dp_anything';
  assertCallFailed(await outcome(() => m4.engine.invite({ action: 'invite', id: pickId })), 'invite when not ready');
  // 直投合成报文同样不得被处理成邀请
  await outcome(() => f.deliver(m6, { fromIp: M4.ip, body: { hello: 'quick-connect' } }));
  assert.deepEqual((await m4.engine.invitations()).outgoing, []);
  assert.deepEqual((await m6.engine.invitations()).incoming, []);
  assert.equal(await peerForDevice(m4, M6.deviceId), undefined);
  assert.equal(await peerForDevice(m6, M4.deviceId), undefined);
  assert.deepEqual(f.fetchCalls, []);
});

test('未注入 quickConnect 时 testInviteInbound 不处理入口（仅测试注入启用）', async (t) => {
  const f = await fixture(t, { withQuickConnect: false });
  const { m6 } = f;
  if (typeof m6.engine.testInviteInbound === 'function') {
    await outcome(() => f.deliver(m6, { fromIp: M4.ip, body: { hello: 'quick-connect' } }));
    assert.deepEqual((await m6.engine.invitations()).incoming, [], '无注入时直投不得建邀请');
  }
  assert.equal(await peerForDevice(m6, M4.deviceId), undefined);
  assert.deepEqual(f.fetchCalls, []);
});
