import { isIPv4 } from 'node:net';

// 私网屏幕入口：只从本机已登录 Tailscale 的只读状态（tailscale.getStatus）
// 为唯一、已配对的设备构造外链。不访问目标、不做发现、不授权、不收集凭据；
// 目标地址只能是已配对行里固定的主机名，调用方不能传入任意 URL/主机。
const SCREEN_PORT = 7443;
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const idValid = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const nodeIdOf = (x) => {
  if (typeof x !== 'string') return null;
  const value = x.trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
};
const isTailnetIPv4 = (ip) => typeof ip === 'string' && isIPv4(ip)
  && /^100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(ip);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// 严格 MagicDNS 形式：<单标签机器名>.<tailnet 标签>.ts.net（共 4 段）。
// 返回规范小写 host 与受信后缀（.<tailnet>.ts.net），不合规返回 null。
function parseMagicDns(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().replace(/\.$/, '').toLowerCase();
  const labels = host.split('.');
  if (labels.length !== 4 || labels[2] !== 'ts' || labels[3] !== 'net') return null;
  if (!LABEL.test(labels[0]) || !LABEL.test(labels[1])) return null;
  return { host, label: labels[0], suffix: `.${labels[1]}.ts.net` };
}

// 错误文案只说清下一步，不回显设备 ID、IP、主机名或底层异常（可能含敏感信息）。
const MSG = {
  invalid: '请求无效：请从已配对设备列表中选择设备，不要输入任意地址。',
  config: '无法读取本机配对配置，请稍后重试。',
  noCli: '本机未读取到 Tailscale 命令行状态，无法确认私网地址。请确认已安装并登录 Tailscale 后重试。',
  offline: '本机 Tailscale 未连接。请打开 Tailscale 并连接后重试，无需重新配对。',
  notFound: '未找到该设备，请确认已在设备列表中完成配对。',
  mismatch: '设备身份不一致或重复，请重新配对后再试。',
  disabled: '该设备已停用，请先启用后再打开屏幕。',
  unpaired: '该设备不是可打开屏幕的已配对设备，请完成普通配对后再试。',
  local: '这是本机设备，远程屏幕不能指向本机；请用打开本机屏幕的方式在手机上访问。',
  peerOffline: '目标设备当前不在线或未出现在 Tailscale 列表中，请确认对方已连接 Tailscale 后重试。',
  ambiguous: '目标设备地址不唯一，无法安全打开屏幕，请检查 Tailscale 设备列表后重试。',
  badHost: '该设备的地址不是可确认的 Tailscale 私网地址，已停止打开，请使用 Tailscale 地址重新配对。',
  crossNet: '目标设备与本机不在同一 Tailscale 网络，已停止打开。',
  missingId: '目标设备缺少必要的 Tailscale 身份信息，请更新 Tailscale 或重新配对后重试。',
  badDns: '目标设备的 Tailscale 名称格式不正确，已停止打开，请检查 Tailscale 后重试。',
  selfBadDns: '本机 Tailscale 名称格式不正确，无法生成屏幕地址，请检查 Tailscale 连接后重试。',
  cancelled: '操作已取消。',
};
const deny = (message, statusCode) => { throw fail(message, statusCode); };

export function createScreenEntry({ getStatus, config, signal } = {}) {
  const readStatus = typeof getStatus === 'function' ? getStatus : null;
  const readConfig = typeof config === 'function' ? config : () => config;
  const checkAborted = () => { if (signal?.aborted) deny(MSG.cancelled, 499); };

  function currentConfig() {
    let cfg;
    try { cfg = readConfig(); } catch { deny(MSG.config, 503); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) deny(MSG.config, 503);
    return cfg;
  }

  async function currentStatus() {
    checkAborted();
    if (!readStatus) deny(MSG.noCli, 503);
    let status;
    // 不把底层异常带进文案：它可能包含本机路径、地址或登录信息。
    try { status = await readStatus(); } catch { deny(MSG.noCli, 503); }
    checkAborted();
    if (!status || typeof status !== 'object' || Array.isArray(status)) deny(MSG.noCli, 503);
    // 只有 CLI 只读列表能证明对端在线与 MagicDNS；仅隧道接口的回退结果不可用。
    if (status.source !== 'cli') deny(MSG.noCli, 503);
    if (status.connected !== true) deny(MSG.offline, 503);
    return status;
  }

  // 已配对口径与 session-devices.active 一致，另加唯一性、精确 deviceId 与 outgoing-only 排除。
  function pairedPeer(cfg, peerId, deviceId) {
    if (!Array.isArray(cfg.peers) || !Array.isArray(cfg.authorizedClients)) deny(MSG.config, 503);
    const byId = cfg.peers.filter(p => p && typeof p === 'object' && p.id === peerId);
    if (byId.length === 0) deny(MSG.notFound, 404);
    if (byId.length > 1) deny(MSG.mismatch, 409);
    const peer = byId[0];
    if (peer.deviceId !== deviceId) deny(MSG.mismatch, 409);
    if (deviceId === cfg.deviceId) deny(MSG.local, 403);
    if (peer.enabled !== true) deny(MSG.disabled, 403);
    if (peer.receiverBootstrap !== undefined || peer.bootstrap !== undefined
      || peer.mailOutgoingOnly === true) deny(MSG.unpaired, 403);
    if (cfg.peers.filter(p => p?.deviceId === deviceId).length !== 1) deny(MSG.mismatch, 409);
    const clients = cfg.authorizedClients.filter(c => c?.deviceId === deviceId);
    if (clients.length !== 1 || clients[0].bootstrap !== undefined) deny(MSG.unpaired, 403);
    return peer;
  }

  function peerHost(peer) {
    let url;
    try { url = new URL(peer.url); } catch { deny(MSG.badHost, 403); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.search || url.hash || url.pathname !== '/') deny(MSG.badHost, 403);
    return url.hostname.replace(/^\[|\]$/g, '');
  }

  // 配对行的主机名只接受两种对齐：Tailscale IPv4 对齐 CLI 行 ip，
  // 或 ts.net MagicDNS 名与 CLI 行 dnsName 精确相等。其余（含局域网/公网名）一律拒绝。
  function cliPeerFor(status, host) {
    const rows = Array.isArray(status.onlinePeers)
      ? status.onlinePeers.filter(row => row && typeof row === 'object') : [];
    let matches;
    if (isTailnetIPv4(host)) {
      matches = rows.filter(row => row.ip === host);
    } else {
      const expected = parseMagicDns(host);
      if (!expected) deny(MSG.badHost, 403);
      matches = rows.filter(row => parseMagicDns(row.dnsName)?.host === expected.host);
    }
    if (matches.length === 0) deny(MSG.peerOffline, 404);
    if (matches.length > 1) deny(MSG.ambiguous, 409);
    return { row: matches[0], rows };
  }

  function screenUrlFor(status, row, rows) {
    const self = parseMagicDns(status.selfDnsName);
    if (!self) deny(MSG.selfBadDns, 503);
    const dns = parseMagicDns(row.dnsName);
    if (!dns) {
      if (typeof row.dnsName === 'string' && row.dnsName.trim()) deny(MSG.badDns, 403);
      deny(MSG.missingId, 503);
    }
    if (dns.suffix !== self.suffix) deny(MSG.crossNet, 403);
    if (dns.host === self.host || row.ip === status.selfIp) deny(MSG.local, 403);
    const nodeId = nodeIdOf(row.nodeId);
    if (!nodeId) deny(MSG.missingId, 503);
    // 另一在线行不得与选中行共享 DNS 名、nodeId 或 IP，否则地址不唯一。
    const ambiguous = rows.some(other => other !== row && (parseMagicDns(other.dnsName)?.host === dns.host
      || nodeIdOf(other.nodeId) === nodeId || (row.ip && other.ip === row.ip)));
    if (ambiguous) deny(MSG.ambiguous, 409);
    if (!isTailnetIPv4(row.ip)) deny(MSG.missingId, 503);
    return `https://${dns.host}:${SCREEN_PORT}/`;
  }

  return async function screenEntry(input = {}) {
    checkAborted();
    if (!input || typeof input !== 'object' || Array.isArray(input)) deny(MSG.invalid, 400);
    const { peerId, deviceId, self } = input;
    if (self === true) {
      if (Object.keys(input).length !== 1) deny(MSG.invalid, 400);
      const cfg = currentConfig();
      if (!idValid(cfg.deviceId)) deny(MSG.config, 503);
      const status = await currentStatus();
      const parsed = parseMagicDns(status.selfDnsName);
      if (!parsed) deny(MSG.selfBadDns, 503);
      if (!isTailnetIPv4(status.selfIp)) deny(MSG.offline, 503);
      checkAborted();
      return { ok: true, url: `https://${parsed.host}:${SCREEN_PORT}/`, deviceId: cfg.deviceId };
    }
    if (Object.keys(input).length !== 2 || !idValid(peerId) || !idValid(deviceId)) deny(MSG.invalid, 400);
    const cfg = currentConfig();
    const peer = pairedPeer(cfg, peerId, deviceId);
    const status = await currentStatus();
    if (pairedPeer(currentConfig(), peerId, deviceId).url !== peer.url) deny(MSG.mismatch, 409);
    const { row, rows } = cliPeerFor(status, peerHost(peer));
    const url = screenUrlFor(status, row, rows);
    checkAborted();
    return { ok: true, url, deviceId };
  };
}
