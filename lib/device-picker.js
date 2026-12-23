import { createHash, timingSafeEqual } from 'node:crypto';
import { isIPv4 } from 'node:net';

const fail = (statusCode, error) => ({ ok: false, error, statusCode });
const isTailscaleIPv4 = (ip) => typeof ip === 'string' && isIPv4(ip)
  && /^100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(ip);
const cleanText = (value, max) => typeof value === 'string'
  ? value.replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
const normDns = (value) => {
  if (typeof value !== 'string') return null;
  const dns = value.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return dns.length <= 253
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(dns) ? dns : null;
};
const validNodeId = (value) => {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length >= 1 && id.length <= 128 && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
};
const isNonDesktop = (os) => /\b(?:ios|android|ipados|tvos|watchos|visionos)\b|iphone|\bipad\b/i.test(os);
const isDesktop = (os) => /mac|darwin|windows|linux|bsd|chrome\s?os/i.test(os);
const ipRank = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const idEqual = (a, b) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

function deviceId(status, row) {
  const material = ['v1', validNodeId(status.selfNodeId), normDns(status.selfDnsName),
    status.selfIp, row.nodeKey, row.dnsKey, row.ip, row.name.toLowerCase()];
  return `dp_${createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32)}`;
}

function excludedHosts(cfg) {
  const ips = new Set(), dnsNames = new Set();
  const peers = [...(cfg?.peers ?? []), ...(cfg?.authorizedClients ?? [])];
  for (const peer of peers) {
    if (!peer || typeof peer !== 'object') continue;
    const dns = normDns(peer.dnsName ?? peer.DNSName);
    if (dns) dnsNames.add(dns);
    if (isTailscaleIPv4(peer.ip)) ips.add(peer.ip);
    if (typeof peer.url === 'string') {
      try {
        const host = new URL(peer.url).hostname;
        if (isTailscaleIPv4(host)) ips.add(host);
        else { const alias = normDns(host); if (alias) dnsNames.add(alias); }
      } catch {}
    }
  }
  return { ips, dnsNames };
}

function candidates(status, cfg) {
  if (!status || typeof status !== 'object' || !Array.isArray(status.onlinePeers)) return [];
  const selfIp = isTailscaleIPv4(status.selfIp) ? status.selfIp : null;
  const selfDns = normDns(status.selfDnsName);
  const selfNode = validNodeId(status.selfNodeId);
  const excluded = excludedHosts(cfg);
  const prelim = [];
  for (const raw of status.onlinePeers) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.online === false || raw.Online === false) continue;
    const ip = raw.ip ?? raw.IP;
    if (!isTailscaleIPv4(ip) || ip === selfIp) continue;
    const dnsKey = normDns(raw.dnsName ?? raw.DNSName);
    if (dnsKey && dnsKey === selfDns) continue;
    const nodeKey = validNodeId(raw.nodeId ?? raw.ID);
    if (nodeKey && nodeKey === selfNode) continue;
    if (excluded.ips.has(ip) || (dnsKey && excluded.dnsNames.has(dnsKey))) continue;
    const os = cleanText(raw.os ?? raw.OS ?? '', 64);
    if (isNonDesktop(os)) continue;
    const name = cleanText(raw.name ?? raw.HostName ?? '', 120) || dnsKey || ip;
    prelim.push({ name, os, ip, dnsKey, nodeKey });
  }
  const deduped = [...new Map(prelim.map((row) => [`${row.ip}\n${row.nodeKey || ''}\n${row.dnsKey || ''}`, row])).values()];
  const count = (key) => { const m = new Map(); for (const r of deduped) if (key(r)) m.set(key(r), (m.get(key(r)) || 0) + 1); return m; };
  const byIp = count((r) => r.ip), byNode = count((r) => r.nodeKey), byDns = count((r) => r.dnsKey);
  return deduped
    .filter((row) => byIp.get(row.ip) === 1
      && (!row.nodeKey || byNode.get(row.nodeKey) === 1)
      && (!row.dnsKey || byDns.get(row.dnsKey) === 1))
    .sort((a, b) => (isDesktop(a.os) ? 0 : 1) - (isDesktop(b.os) ? 0 : 1)
      || a.name.localeCompare(b.name) || ipRank(a.ip) - ipRank(b.ip))
    .map((row) => ({ ...row, id: deviceId(status, row) }));
}

const claimError = (err) => {
  const code = Number.isInteger(err?.statusCode) ? err.statusCode
    : Number.isInteger(err?.status) ? err.status : 502;
  const statusCode = [400, 401, 403, 404, 409].includes(code) ? code : 502;
  const error = {
    400: '配对信息无效，请重新输入普通 8 位配对码。',
    401: '配对码无效或已过期，请在对方设备上重新获取后重试。',
    403: '对方拒绝了此次配对，请确认配对码无误后重试。',
    404: '所选设备已离线或列表已变化，请刷新后重新选择。',
    409: '设备状态有变化，请刷新后重新选择。',
  }[statusCode] || '配对未完成，请确认对方设备在线后重试。';
  return fail(statusCode, error);
};

export function createDevicePicker({ getStatus, config, normalizePairingInput, claim, signal } = {}) {
  let pairing = false;
  const readConfig = () => {
    try { const cfg = typeof config === 'function' ? config() : config; return cfg && typeof cfg === 'object' ? cfg : {}; }
    catch { return {}; }
  };
  const readableStatus = async () => {
    if (typeof getStatus !== 'function') return null;
    return getStatus();
  };
  const availableOf = (status) => status?.connected === true && isTailscaleIPv4(status.selfIp)
    && Array.isArray(status?.onlinePeers) && status?.source === 'cli';

  // Do not issue an address along with the clickable invitation. Resolve
  // the selected row again on the host, after the user chooses Connect.
  async function resolveTarget(id) {
    const status = await readableStatus();
    const row = !signal?.aborted && availableOf(status) && typeof id === 'string'
      && candidates(status, readConfig()).find(r => idEqual(r.id, id));
    if (!row?.nodeKey) throw Object.assign(new Error('请刷新在线设备列表。'), { statusCode: 404 });
    return { ip: row.ip, selfIp: status.selfIp, nodeId: row.nodeKey, name: row.name };
  }

  async function devices() {
    try {
      if (signal?.aborted) return { ok: true, connected: false, available: false, devices: [] };
      const status = await readableStatus();
      const connected = status?.connected === true;
      if (!availableOf(status)) return { ok: true, connected, available: false, devices: [] };
      return { ok: true, connected: true, available: true,
        devices: candidates(status, readConfig()).map(({ id, name, os, ip }) => ({ id, name, os, ip })) };
    } catch {
      return { ok: true, connected: false, available: false, devices: [] };
    }
  }

  async function pair(input) {
    if (pairing) return fail(409, '正在配对，请勿重复提交。');
    pairing = true;
    try {
      if (signal?.aborted) return fail(503, '暂时无法配对，请重新打开添加设备后再试。');
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return fail(400, '配对信息不完整，请重新选择设备并输入配对码。');
      }
      const keys = Object.keys(input);
      if (keys.length !== 2 || !Object.hasOwn(input, 'id') || !Object.hasOwn(input, 'code')
        || typeof input.id !== 'string' || !input.id.trim() || input.id.trim().length > 128
        || typeof input.code !== 'string' || !input.code.trim()) {
        return fail(400, '配对信息不完整，请重新选择设备并输入配对码。');
      }
      if (typeof normalizePairingInput !== 'function' || typeof claim !== 'function') {
        return fail(503, '配对功能暂时不可用，请稍后重试。');
      }
      let parsed;
      try { parsed = normalizePairingInput(input.code); }
      catch { return fail(400, '配对码无效，请重新输入对方设备显示的配对码。'); }
      if (parsed?.kind !== 'lan-code' || typeof parsed.normalized !== 'string'
        || !/^[A-HJ-NP-Z2-9]{8}$/i.test(parsed.normalized)) {
        return fail(400, '该配对码不是普通 8 位配对码，请在对方设备上重新获取普通配对码。');
      }
      const code = parsed.normalized.toUpperCase();
      let status;
      try { status = await readableStatus(); }
      catch { return fail(503, '暂时无法读取本机网络状态，请确认本机网络已连接后重试。'); }
      if (signal?.aborted) return fail(503, '暂时无法配对，请重新打开添加设备后再试。');
      if (!availableOf(status)) {
        return fail(503, '本机网络未连接或暂时无法读取设备列表，请连接后重试。');
      }
      const pickedId = input.id.trim();
      const matched = candidates(status, readConfig()).find((row) => idEqual(row.id, pickedId));
      if (!matched) return fail(404, '所选设备已离线或列表已变化，请刷新后重新选择。');
      let result;
      try { result = await claim(code, { hostOverride: `${matched.ip}:38420`, picked: true }); }
      catch (err) { return claimError(err); }
      if (result && typeof result === 'object' && result.ok === false) return claimError(result);
      return result && typeof result === 'object' ? result : { ok: true };
    } finally {
      pairing = false;
    }
  }

  return { devices, pair, resolveTarget };
}
