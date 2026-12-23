import assert from 'node:assert/strict';
import test from 'node:test';
import { createDevicePicker } from '../lib/device-picker.js';

// Pure stub with the same contract as sync-engine normalizePairingInput.
function normalizePairingInput(raw) {
  if (typeof raw !== 'string' || raw.length > 16020) throw new Error('Invalid pairing code');
  const input = raw.trim();
  if (input.startsWith('dsh-sync://')) return { kind: 'legacy' };
  const match = /^([A-HJ-NP-Z2-9]{4})[- ]?([A-HJ-NP-Z2-9]{4})(?:@(.+))?$/i.exec(input);
  if (!match) throw new Error('Invalid pairing code');
  const normalized = `${match[1]}${match[2]}`.toUpperCase();
  return match[3] ? { kind: 'direct', normalized } : { kind: 'lan-code', normalized };
}

const peerRow = (patch = {}) => ({
  name: 'Office Mac', os: 'macOS', ip: '100.101.102.103',
  dnsName: 'office-mac.tailnet.ts.net', nodeId: 'nOfficeNode1', ...patch,
});
const status = (patch = {}) => ({
  connected: true, source: 'cli', selfIp: '100.101.102.101',
  selfDnsName: 'this-mac.tailnet.ts.net',
  onlinePeers: [peerRow()], ...patch,
});

function picker({ statusValue, configValue = { peers: [] }, claimImpl, signal } = {}) {
  const calls = [];
  let current = statusValue === undefined ? status() : statusValue;
  const claim = claimImpl ?? (async (code, options) => {
    calls.push({ code, options });
    return { ok: true, peer: { id: 'peer-1' }, remoteDevice: { id: 'dev-1' } };
  });
  const devicePicker = createDevicePicker({
    getStatus: async () => (typeof current === 'function' ? current() : current),
    config: () => configValue,
    normalizePairingInput,
    claim,
    signal,
  });
  return { picker: devicePicker, calls, setStatus: (value) => { current = value; } };
}

test('devices lists only valid unpaired desktop-first candidates with opaque stable ids', async () => {
  const { picker: p } = picker({
    configValue: { peers: [
      { url: 'http://100.101.102.110:38420' },
      { dnsName: 'paired-host.tailnet.ts.net.', url: 'https://paired-host.tailnet.ts.net:38420' },
    ] },
    statusValue: status({ onlinePeers: [
      peerRow({ name: 'Phone', os: 'iOS', ip: '100.101.102.109', nodeId: 'nPhone', dnsName: 'phone.tailnet.ts.net' }),
      peerRow({ name: 'Dev Linux', os: 'Linux', ip: '100.101.102.104', nodeId: 'nDevLinux', dnsName: 'dev.tailnet.ts.net' }),
      peerRow(),
      peerRow({ name: 'Mystery', os: '', ip: '100.101.102.105', nodeId: 'nMystery', dnsName: 'mystery.tailnet.ts.net' }),
      peerRow({ name: 'Self', ip: '100.101.102.101', nodeId: 'nSelf', dnsName: 'this-mac.tailnet.ts.net' }),
      peerRow({ name: 'LAN', ip: '192.168.1.20', nodeId: 'nLan', dnsName: 'lan.tailnet.ts.net' }),
      peerRow({ name: 'Public', ip: '8.8.8.8', nodeId: 'nPub', dnsName: 'pub.tailnet.ts.net' }),
      peerRow({ name: 'V6', ip: 'fd7a:115c:a1e0::1', nodeId: 'nV6', dnsName: 'v6.tailnet.ts.net' }),
      peerRow({ name: 'PairedIp', ip: '100.101.102.110', nodeId: 'nPairedIp', dnsName: 'other.tailnet.ts.net' }),
      peerRow({ name: 'PairedDns', ip: '100.101.102.111', nodeId: 'nPairedDns', dnsName: 'paired-host.tailnet.ts.net' }),
      peerRow({ name: 'ClashA', ip: '100.101.102.112', nodeId: 'nClashA', dnsName: 'a.tailnet.ts.net' }),
      peerRow({ name: 'ClashB', ip: '100.101.102.112', nodeId: 'nClashB', dnsName: 'b.tailnet.ts.net' }),
    ] }),
  });
  const first = await p.devices();
  assert.deepEqual(Object.keys(first).sort(), ['available', 'connected', 'devices', 'ok']);
  assert.equal(first.ok, true); assert.equal(first.connected, true); assert.equal(first.available, true);
  assert.deepEqual(first.devices.map((d) => d.name), ['Dev Linux', 'Office Mac', 'Mystery']);
  for (const device of first.devices) {
    assert.deepEqual(Object.keys(device).sort(), ['id', 'ip', 'name', 'os']);
    assert.match(device.id, /^dp_[0-9a-f]{32}$/);
  }
  const office = first.devices.find((d) => d.name === 'Office Mac');
  assert.ok(!JSON.stringify(first).includes('nOfficeNode1'));
  assert.ok(!JSON.stringify(first).includes('office-mac.tailnet'));
  assert.equal((await p.devices()).devices.find((d) => d.name === 'Office Mac').id, office.id);
});

test('devices falls back to an empty list when CLI/status is unavailable', async () => {
  for (const statusValue of [
    () => { throw new Error('cli missing secret'); },
    status({ connected: false, source: 'cli', onlinePeers: [] }),
    status({ connected: true, source: 'interface', onlinePeers: [] }),
    null,
  ]) {
    const { picker: p } = picker({ statusValue });
    const result = await p.devices();
    assert.equal(result.ok, true);
    assert.equal(result.available, false);
    assert.deepEqual(result.devices, []);
    assert.ok(!JSON.stringify(result).includes('secret'));
  }
});

test('pair rechecks fresh status and claims only the picked IP at the default port', async () => {
  const { picker: p, calls } = picker();
  const { devices } = await p.devices();
  const result = await p.pair({ id: devices[0].id, code: 'abcd-efgh' });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].code, 'ABCDEFGH');
  assert.deepEqual(calls[0].options, { hostOverride: '100.101.102.103:38420', picked: true });
});

test('pair rejects direct, legacy, injected-host, wrong-id and stale targets without claiming', async () => {
  const { picker: p, calls, setStatus } = picker();
  const [device] = (await p.devices()).devices;
  const rejected = [
    [{ id: device.id, code: 'ABCDEFGH@100.101.102.103:9999' }, 400],
    [{ id: device.id, code: 'dsh-sync://secret' }, 400],
    [{ id: device.id, code: 'ABCDEFGH', host: '100.101.102.103:9999' }, 400],
    [{ id: device.id, code: 'ABCDEFGH', hostOverride: 'evil.example:38420' }, 400],
    [{ id: 'nOfficeNode1', code: 'ABCDEFGH' }, 404],
    [{ id: 'dp_deadbeef', code: 'ABCDEFGH' }, 404],
    [{ id: device.id, code: 'short' }, 400],
    [{ code: 'ABCDEFGH' }, 400],
  ];
  for (const [input, statusCode] of rejected) {
    const result = await p.pair(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.statusCode, statusCode);
    assert.equal(typeof result.error, 'string');
  }
  setStatus(status({ onlinePeers: [] }));
  assert.equal((await p.pair({ id: device.id, code: 'ABCDEFGH' })).statusCode, 404);
  assert.equal(calls.length, 0);
});

test('pair blocks concurrent submissions and sanitizes claim failures', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let claimCalls = 0;
  const { picker: p } = picker({
    claimImpl: async () => { claimCalls++; await gate; throw new Error('boom 100.101.102.103 nOfficeNode1 ABCDEFGH'); },
  });
  const [device] = (await p.devices()).devices;
  const first = p.pair({ id: device.id, code: 'ABCDEFGH' });
  const second = await p.pair({ id: device.id, code: 'ABCDEFGH' });
  assert.equal(second.statusCode, 409);
  release();
  const firstResult = await first;
  assert.equal(claimCalls, 1);
  assert.equal(firstResult.statusCode, 502);
  const serialized = JSON.stringify(firstResult);
  assert.ok(!serialized.includes('100.101.102.103'));
  assert.ok(!serialized.includes('nOfficeNode1'));
  assert.ok(!serialized.includes('ABCDEFGH'));
  const again = await p.pair({ id: device.id, code: 'ABCDEFGH' });
  assert.equal(again.ok, false);
  assert.equal(claimCalls, 2, 'guard releases after completion');
});

test('pair preserves a safe claim status code and rejects an aborted picker', async () => {
  const denied = picker({
    claimImpl: async () => { throw Object.assign(new Error('HTTP 401 token=secret'), { statusCode: 401 }); },
  });
  const [device] = (await denied.picker.devices()).devices;
  const result = await denied.picker.pair({ id: device.id, code: 'ABCDEFGH' });
  assert.equal(result.statusCode, 401);
  assert.ok(!JSON.stringify(result).includes('secret'));

  const controller = new AbortController();
  controller.abort();
  const aborted = picker({ signal: controller.signal });
  const [abortedDevice] = (await aborted.picker.devices()).devices ?? [];
  assert.equal(abortedDevice, undefined);
  const abortedResult = await aborted.picker.pair({ id: 'dp_anything', code: 'ABCDEFGH' });
  assert.equal(abortedResult.ok, false);
  assert.equal(aborted.calls.length, 0);
});
