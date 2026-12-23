import https from 'node:https';
import { isIPv4 } from 'node:net';

// 内嵌屏幕能力探针：被控端新 Mac 的 HEAD /dsh-view（204 + x-dsh-screen: inline-v1）
// 是唯一能力证明，旧版只能独立标签打开。本函数只在本地 DSH owner 显式点屏幕后
// 被调用（不触发任何内容或唤醒授权），调用方已用 screen-entry 与 CLI 状态完成
// 配对、私网与设备标识验证；这里仍独立复核 URL、状态与对端身份，拒绝歧义、
// 凭证、跨尾网域名、非 100.64/10 地址与缺精确身份的情形，永不抛错。
// 连接只直连 status 中与域名唯一匹配的私网 IPv4（字面量 IP，不走 DNS、不走代理、
// 不跟随重定向），TLS servername 与 Host 使用精确 MagicDNS，证书校验不跳过，
// 请求不携带任何凭据；仅返回确切 204 + inline-v1 头时为 true，其余一律 false。
const SCREEN_PORT = 7443;
const PROBE_PATH = '/dsh-view';
const PROBE_TIMEOUT_MS = 3000;
const PROBE_HEADER = 'x-dsh-screen';
const PROBE_HEADER_VALUE = 'inline-v1';
const isTailnetIPv4 = (ip) => typeof ip === 'string' && isIPv4(ip)
  && /^100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(ip);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const nodeIdOf = (x) => {
  if (typeof x !== 'string') return null;
  const value = x.trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
};

// 与 screen-entry 同一口径的严格 MagicDNS：<机器名>.<tailnet>.ts.net（共 4 段），
// 去尾点并规范小写后返回 host 与后缀（.<tailnet>.ts.net）。
function parseMagicDns(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().replace(/\.$/, '').toLowerCase();
  const labels = host.split('.');
  if (labels.length !== 4 || labels[2] !== 'ts' || labels[3] !== 'net') return null;
  if (!LABEL.test(labels[0]) || !LABEL.test(labels[1])) return null;
  return { host, label: labels[0], suffix: `.${labels[1]}.ts.net` };
}

// 目标 URL 必须是严格完整的 https://<host>.<net>.ts.net:7443/：无凭证、
// 无查询/片段、根路径、端口显式 7443、主机名是合法 MagicDNS（不是 IP 字面量）。
function parseTargetUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+:7443\/$/i.test(value) || /\s/.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/' || url.port !== String(SCREEN_PORT)) return null;
  return parseMagicDns(url.hostname);
}

// status 必须是 CLI 只读状态且本机已连接；URL 域名须在 onlinePeers 里唯一命中，
// 命中行须与本机同尾网、非本机自身，且 ip/dnsName/nodeId 齐备精确：
// ip 是 100.64/10、dnsName 与 URL 规范主机精确相等（后缀同本机）、nodeId 合法，
// 并与本机 selfIp/selfNodeId 不冲突；任一其他行共享 DNS、IP 或 nodeId 视为歧义拒绝。
function resolvePeer(status, target) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
  if (status.connected !== true || status.source !== 'cli') return null;
  const self = parseMagicDns(status.selfDnsName);
  if (!self || !isTailnetIPv4(status.selfIp)) return null;
  const selfNodeId = nodeIdOf(status.selfNodeId);
  if (!selfNodeId) return null;
  if (!Array.isArray(status.onlinePeers)) return null;
  const rows = status.onlinePeers.filter(row => row && typeof row === 'object' && !Array.isArray(row));
  const matches = rows.filter(row => parseMagicDns(row.dnsName)?.host === target.host);
  if (matches.length !== 1) return null;
  const peer = matches[0];
  const dns = parseMagicDns(peer.dnsName);
  if (!dns || dns.suffix !== self.suffix || dns.host === self.host) return null;
  if (!isTailnetIPv4(peer.ip) || peer.ip === status.selfIp) return null;
  const nodeId = nodeIdOf(peer.nodeId);
  if (!nodeId || nodeId === selfNodeId) return null;
  const ambiguous = rows.some(other => other !== peer && (parseMagicDns(other.dnsName)?.host === dns.host
    || nodeIdOf(other.nodeId) === nodeId || other.ip === peer.ip));
  if (ambiguous) return null;
  return { ip: peer.ip, dnsHost: dns.host };
}

// 响应头名按 HTTP 语义大小写不敏感地查找（真实 Node 已小写化，假请求可能保留原样）。
function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof headers.get === 'function') {
    for (const candidate of [name, 'X-DSH-Screen']) {
      try {
        const value = headers.get(candidate);
        if (value !== undefined) return value;
      } catch { return undefined; }
    }
    return undefined;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) return headers[key];
  }
  return undefined;
}

function probe(peer, signal, request) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let res = null;
    let timer = null;
    const destroySocket = () => {
      try { if (res && typeof res.destroy === 'function') res.destroy(); } catch { /* 释放失败不改变结论 */ }
      try {
        if (req && typeof req.destroy === 'function') req.destroy();
        else if (req && typeof req.abort === 'function') req.abort();
      } catch { /* 释放失败不改变结论 */ }
    };
    const onAbort = () => finish(false);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        else if (signal && typeof signal.off === 'function') signal.off('abort', onAbort);
        else if (signal && typeof signal.removeListener === 'function') signal.removeListener('abort', onAbort);
      } catch { /* 监听器清理失败不改变结论 */ }
      destroySocket();
      resolve(value);
    };

    // 绝对截止 ≤3000ms：与选项里的套接字超时并行，任一到达即以 false 收尾并销毁请求，
    // 保证假请求与真请求在挂起时同样及时返回、同样释放套接字。
    timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    try {
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      else if (signal && typeof signal.on === 'function') signal.on('abort', onAbort);
      else if (signal && typeof signal.addListener === 'function') signal.addListener('abort', onAbort);
    } catch { finish(false); return; }
    if (signal?.aborted) { finish(false); return; }

    const options = {
      protocol: 'https:',
      hostname: peer.ip,
      host: peer.ip,
      port: SCREEN_PORT,
      path: PROBE_PATH,
      method: 'HEAD',
      servername: peer.dnsHost,
      headers: { host: `${peer.dnsHost}:${SCREEN_PORT}` },
      rejectUnauthorized: true,
      timeout: PROBE_TIMEOUT_MS,
      agent: false,
    };
    if (signal !== undefined) options.signal = signal;
    const onResponse = (response) => {
      res = response ?? null;
      let ok = false;
      try {
        ok = response?.statusCode === 204 && headerValue(response.headers, PROBE_HEADER) === PROBE_HEADER_VALUE;
      } catch { ok = false; }
      finish(ok);
    };
    try { req = request(options, onResponse); } catch { finish(false); return; }
    if (req && (typeof req === 'object' || typeof req === 'function') && typeof req.on === 'function') {
      try {
        req.on('error', () => finish(false));
        req.on('timeout', () => finish(false));
        req.on('response', onResponse);
      } catch { finish(false); return; }
    }
    if (settled) return;
    if (signal?.aborted) { finish(false); return; }
    try { if (req && typeof req.end === 'function') req.end(); } catch { finish(false); return; }
    if (settled) destroySocket();
  });
}

export async function supportsInline(input, request = https.request) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const { url, status, signal } = input;
    if (signal?.aborted) return false;
    if (typeof request !== 'function') return false;
    const target = parseTargetUrl(url);
    if (!target) return false;
    const peer = resolvePeer(status, target);
    if (!peer) return false;
    if (signal?.aborted) return false;
    return await probe(peer, signal, request);
  } catch {
    return false;
  }
}
