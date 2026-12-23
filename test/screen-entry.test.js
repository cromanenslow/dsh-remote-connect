import assert from 'node:assert/strict';
import test from 'node:test';
import { createScreenEntry } from '../lib/screen-entry.js';
import { statusFromCli } from '../lib/tailscale-helper.js';

// 纯合成数据：不连网、不读真实配置、不启动 Tailscale。
const SELF_DNS = 'laptop.tail12345.ts.net';
const PEER_DNS = 'phone.tail12345.ts.net';
const SELF_IP = '100.65.0.1';
const PEER_IP = '100.65.0.2';
const PEER_URL = `https://${PEER_DNS}:7443/`;

const peerRow = (overrides = {}) => ({
  name: 'phone', os: 'Android', ip: PEER_IP, dnsName: PEER_DNS, nodeId: 'nPeer123', ...overrides,
});
const statusOf = (overrides = {}) => ({
  source: 'cli', connected: true, selfIp: SELF_IP, selfDnsName: SELF_DNS,
  onlinePeers: [peerRow()], onlinePeerIps: [PEER_IP], ...overrides,
});
const peerOf = (overrides = {}) => ({
  id: 'peer-1', deviceId: 'remote-device', name: 'phone', enabled: true,
  url: `http://${PEER_IP}:38420`, ...overrides,
});
const configOf = ({ peer, client, deviceId = 'local-device' } = {}) => ({
  deviceId,
  peers: [peer ?? peerOf()],
  authorizedClients: [client === null ? null : (client ?? { id: 'client-1', deviceId: 'remote-device', name: 'phone' })]
    .filter(Boolean),
});
const entryOf = ({ status = statusOf(), config = configOf(), signal, getStatus } = {}) =>
  createScreenEntry({ getStatus: getStatus ?? (async () => status), config: () => config, signal });

async function rejects(promise, statusCode, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.statusCode, statusCode);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('statusFromCli 给在线行加去尾点 dnsName 与 Peer.ID，无值时不加键', () => {
  const withIds = statusFromCli({
    BackendState: 'Running',
    Self: { Online: true, TailscaleIPs: [SELF_IP], DNSName: `${SELF_DNS}.`, ID: 'nSelf1' },
    Peer: { k: { ID: 'nPeer123', HostName: 'phone', DNSName: `${PEER_DNS}.`, Online: true, OS: 'Android', TailscaleIPs: [PEER_IP] } },
  });
  assert.deepEqual(withIds.onlinePeers, [
    { name: 'phone', os: 'Android', ip: PEER_IP, dnsName: PEER_DNS, nodeId: 'nPeer123' },
  ]);

  const legacy = statusFromCli({
    BackendState: 'Running',
    Self: { Online: true, TailscaleIPs: [SELF_IP], DNSName: `${SELF_DNS}.` },
    Peer: { k: { HostName: 'remote', Online: true, TailscaleIPs: [PEER_IP] } },
  });
  assert.deepEqual(legacy.onlinePeers, [{ name: 'remote', os: '', ip: PEER_IP }]);
  assert.equal('dnsName' in legacy.onlinePeers[0], false);
  assert.equal('nodeId' in legacy.onlinePeers[0], false);
});

test('按配对行 IPv4 对齐与按 MagicDNS 对齐都构造同一可信地址', async () => {
  const byIp = entryOf();
  assert.deepEqual(await byIp({ peerId: 'peer-1', deviceId: 'remote-device' }),
    { ok: true, url: PEER_URL, deviceId: 'remote-device' });

  const byDns = entryOf({ config: configOf({ peer: peerOf({ url: `http://${PEER_DNS}:38420` }) }) });
  assert.deepEqual(await byDns({ peerId: 'peer-1', deviceId: 'remote-device' }),
    { ok: true, url: PEER_URL, deviceId: 'remote-device' });
});

test('self:true 用本机 CLI 的 DNS 名返回同约束地址（去尾点、规范小写）', async () => {
  const entry = entryOf({ status: statusOf({ selfDnsName: 'LAPTOP.TAIL12345.TS.NET.' }) });
  assert.deepEqual(await entry({ self: true }),
    { ok: true, url: `https://${SELF_DNS}:7443/`, deviceId: 'local-device' });
});

test('无效选择与未配对/停用/bootstrap/outgoing-only/本机都明确拒绝', async () => {
  const entry = entryOf();
  await rejects(entry({}), 400, /不要输入任意地址/);
  await rejects(entry({ peerId: 'peer-1' }), 400, /不要输入任意地址/);
  await rejects(entry({ peerId: 'peer-1', deviceId: 'bad id!' }), 400, /不要输入任意地址/);
  await rejects(entry({ peerId: 'missing', deviceId: 'remote-device' }), 404, /完成配对/);
  await rejects(entry({ peerId: 'peer-1', deviceId: 'other-device' }), 409, /身份不一致/);

  const cases = [
    [configOf({ peer: peerOf({ enabled: false }) }), 403, /已停用/],
    [configOf({ peer: peerOf({ receiverBootstrap: { nodeId: 'nPeer123', receiverNodeId: 'nSelf1' } }) }), 403, /已配对设备/],
    [configOf({ peer: peerOf({ mailOutgoingOnly: true }) }), 403, /已配对设备/],
    [configOf({ client: { id: 'client-1', deviceId: 'remote-device', bootstrap: { nodeId: 'nPeer123' } } }), 403, /已配对设备/],
    [configOf({ client: null }), 403, /已配对设备/],
    [configOf({ deviceId: 'remote-device' }), 403, /本机设备/],
  ];
  for (const [config, code, pattern] of cases) {
    await rejects(entryOf({ config })({ peerId: 'peer-1', deviceId: 'remote-device' }), code, pattern);
  }

  const duplicated = configOf();
  duplicated.peers.push(peerOf({ id: 'peer-2' }));
  await rejects(entryOf({ config: duplicated })({ peerId: 'peer-1', deviceId: 'remote-device' }), 409, /重复/);
});

test('无 CLI、离线与本机状态异常不可用，且不回显底层异常', async () => {
  await rejects(entryOf({ status: statusOf({ source: 'interface' }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    503, /命令行状态/);
  await rejects(entryOf({ status: statusOf({ connected: false }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    503, /未连接/);
  await assert.rejects(
    entryOf({ getStatus: async () => { throw new Error(`boom ${PEER_IP} ${PEER_DNS}`); } })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.message.includes(PEER_IP), false);
      assert.equal(error.message.includes(PEER_DNS), false);
      return true;
    });
  await rejects(createScreenEntry({ getStatus: null, config: () => configOf() })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    503, /命令行状态/);
  await rejects(entryOf({ status: statusOf({ selfDnsName: 'laptop.local' }) })({ self: true }), 503, /名称格式不正确/);
});

test('离线、歧义、任意主机、跨网与旧数据缺身份都拒绝，不做网络发现', async () => {
  await rejects(entryOf({ status: statusOf({ onlinePeers: [] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    404, /不在线/);
  await rejects(entryOf({ status: statusOf({ onlinePeers: [peerRow(), peerRow({ name: 'clone', nodeId: 'nOther9' })] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    409, /不唯一/);
  await rejects(entryOf({ status: statusOf({ onlinePeers: [peerRow(), peerRow({ ip: '100.65.0.9' })] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    409, /不唯一/);

  for (const url of ['http://192.168.1.5:38420', 'http://127.0.0.1:38420', 'http://example.com:38420', 'not a url']) {
    await rejects(entryOf({ config: configOf({ peer: peerOf({ url }) }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
      403, /私网地址/);
  }

  await rejects(entryOf({ status: statusOf({ onlinePeers: [peerRow({ dnsName: 'phone.other999.ts.net' })] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    403, /同一 Tailscale 网络/);
  await rejects(entryOf({ status: statusOf({ onlinePeers: [peerRow({ dnsName: 'a.b.tail12345.ts.net' })] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    403, /名称格式不正确/);
  const noDns = peerRow(); delete noDns.dnsName;
  await rejects(entryOf({ status: statusOf({ onlinePeers: [noDns] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    503, /缺少必要的 Tailscale 身份信息/);
  const noNode = peerRow(); delete noNode.nodeId;
  await rejects(entryOf({ status: statusOf({ onlinePeers: [noNode] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    503, /缺少必要的 Tailscale 身份信息/);
  await rejects(entryOf({ status: statusOf({ onlinePeers: [peerRow({ nodeId: 'bad id!' })] }) })({ peerId: 'peer-1', deviceId: 'remote-device' }),
    503, /缺少必要的 Tailscale 身份信息/);
});

test('取消信号在入口处生效', async () => {
  const controller = new AbortController();
  controller.abort();
  await rejects(entryOf({ signal: controller.signal })({ peerId: 'peer-1', deviceId: 'remote-device' }), 499, /已取消/);
});
