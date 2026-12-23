import { createServer, request as httpRequest } from 'node:http';
import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveDshHome, resolveAgentsHome, resolveSyncStateDir, getLocalNetworkAddresses, isValidRelativePosixPath } from './paths.js';
import { scanLocalSessions, readSessionTransferPayload, readSessionAttachmentRefs, importSessionTransferPayload, repairLegacySyncedSessions, validSessionBase, verifiedFork, forkId } from './sessions-sync.js';
import { createSessionManagement } from './session-management.js';
import { createManagementTransport } from './management-transport.js';
import { createChangeSync, MAX_CHANGED_SESSIONS } from './change-sync.js';
import { createChunkTransport, CHUNK_LIMIT } from './chunk-transport.js';
import { createLegacyBackoff } from './legacy-backoff.js';
import { createScreenEntry } from './screen-entry.js';
import { supportsInline } from './screen-inline.js';
import { deskEntry } from './desk-entry.js';
import { createDevicePicker } from './device-picker.js';
import { createQuickConnect } from './quick-connect.js';
import { createSessionDevices } from './session-devices.js';
import { attachmentKeyValid, encodeAttachment, importAttachment } from './session-attachments.js';
import { scanLocalSkills, readSkillFile, writeSkillFile } from './skills-sync.js';
import { collectLocalModelConfig, applyRemoteModelConfig } from './models-sync.js';
import { collectPluginSelection, applyPluginSelection, availablePluginSelections, isValidPluginBundleName, MAX_PLUGIN_SELECTION } from './plugins-sync.js';
import { createTailscaleManager, hasTailscaleTunnel } from './tailscale-helper.js';
import { createUpdateChannel, emptyUpdateConfig, githubUpdateCredentialKey, isGithubUpdateToken, normalizeUpdateConfig, UPDATE_INTERVAL_MS } from './update-channel.js';
import { announceLiveRevision } from './update-install.js';
import { MAX_RELEASE_WIRE_BYTES, compareVersions, releaseKeyFingerprint } from './update-release.js';
import { normalizeEnrollmentRepository, newEnrollmentChallenge, verifyEnrollmentOffer } from './plugin-enrollment.js';
import { createMailTransport, mailOrigin } from './mail-transport.js';
import { createMailBox } from './mail-box.js';
import { createMailSessions } from './mail-session.js';
import { createMailSetup } from './mail-setup.js';
import { checkMailVersion } from './mail-version.js';

const PLUGIN_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const updateLanesKey = Symbol.for('@local/dsh-cross-sync/update-lanes/v1');
const updateLanes = globalThis[updateLanesKey] ??= new Map();

const TOKEN_KEY = 'dsh-cross-sync/tokens';
const LIMIT = 64 * 1024 * 1024;
// Use bytes on the wire (including base64), not the much smaller event log.
// Leave short requests alone and stay within the older receiver's five-minute
// request window. At 3 Mbit/s a 46 MiB sync cannot finish in two minutes.
export function sessionTransferTimeout(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > LIMIT) return 120_000;
  return Math.min(300_000, Math.max(120_000, 20_000 + Math.ceil(bytes / (160 * 1024)) * 1000));
}
const API = '/sync/v1';
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_TTL = 600_000;
const PEER_PORT = 38420;
const DISCOVERY_PORT = 38421;
const UDP_LIMIT = 1024;
const MAX_BOOTSTRAP_NODES = 64;
const MAX_BOOTSTRAP_LOOKUPS = 8;
const kinds = ['sessions', 'skills', 'models', 'plugins'];
const counts = () => ({ sessions: 0, skills: 0, models: 0, attachments: 0, plugins: 0 });
const idle = () => ({ active: false, phase: '', peerId: null, progress: 0, detail: '' });
const defaults = () => ({
  deviceId: randomUUID(), deviceName: os.hostname(), serverEnabled: true,
  listenHost: '0.0.0.0', listenPort: PEER_PORT, discoveryPort: DISCOVERY_PORT, keepAwake: false, tailscaleOnly: false, autoSyncEnabled: true, autoSyncIntervalMinutes: 5,
  scopes: { sessions: true, skills: true, models: true, plugins: false }, skillOptions: { includeSymlinks: false },
  pluginSync: { sourcePeerId: '', bundles: [], syncVersions: false },
  packageUpdates: emptyUpdateConfig(),
  bootstrap: { allowedNodeIds: [] },
  modelFilter: { excludeLocalModels: true, includeMagpieGateway: true, excludePatterns: ['ollama', 'lmstudio', 'lm-studio', 'llamacpp', 'llama-cpp', 'vllm', 'localai', 'mlx', 'xinference', 'jan', 'gpt4all'] },
  workspaceMappings: [], peers: [], authorizedClients: [], modelConfigMeta: { lastHash: null, updatedAt: 0 },
});
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const object = (x) => x && typeof x === 'object' && !Array.isArray(x);
const freshToken = () => `dshs_${randomBytes(16).toString('hex')}`;
const tokenValid = (x) => typeof x === 'string' && /^[!-~]{1,4096}$/.test(x);
const idValid = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const nodeIdValid = (x) => typeof x === 'string' && /^n[A-Za-z0-9_-]{1,127}$/.test(x);
const bootstrapChallengeValid = (x) => typeof x === 'string' && x.length === 64 && /^[0-9a-f]+$/.test(x);
const exec = promisify(execFile);
const errText = (err) => String(err?.message || err).slice(0, 500);
const numberTime = (x) => typeof x === 'number' ? x : Date.parse(x) || 0;
const digest = (x) => createHash('sha256').update(x).digest();
const boundedText = (x, max) => typeof x === 'string' ? x.trim().slice(0, max) || null : null;
const validVersion = (version) => {
  try { compareVersions(version, version); return version; } catch { return null; }
};

export function deviceOsLabel() {
  if (process.platform === 'win32') return `Windows NT ${os.release().split('.').slice(0, 2).join('.')} ${process.arch}`;
  if (process.platform === 'darwin') return 'macOS';
  if (process.platform === 'linux') return 'Linux';
  return os.type();
}

function peerUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw fail('Invalid peer URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw fail('Peer URL must be an HTTP(S) origin without credentials');
  }
  return url.origin;
}

function optionalOrigin(value) {
  if (typeof value !== 'string') return null;
  try { return peerUrl(value); } catch { return null; }
}

function pairingTarget(value) {
  if (typeof value !== 'string' || !value.trim()) throw fail('Pairing host required');
  const input = value.trim();
  if (/^https?:\/\//i.test(input)) return peerUrl(input);
  const match = /^(\[[0-9a-f:.]+\]|[^\s:/?#@\\]+)(?::([0-9]{1,5}))?$/i.exec(input);
  if (!match || match[2] === '0') throw fail('Invalid pairing host');
  return peerUrl(`http://${match[1]}:${match[2] ?? PEER_PORT}`);
}

export function normalizePairingInput(raw) {
  if (typeof raw !== 'string' || raw.length > 16_020) throw fail('Invalid pairing code');
  const input = raw.trim();
  if (input.startsWith('dsh-sync://')) return { kind: 'legacy' };
  const match = /^([A-HJ-NP-Z2-9]{4})[- ]?([A-HJ-NP-Z2-9]{4})(?:@(.+))?$/i.exec(input);
  if (!match) throw fail('Invalid pairing code');
  const normalized = `${match[1]}${match[2]}`.toUpperCase();
  return match[3] ? { kind: 'direct', normalized, targetUrl: pairingTarget(match[3]) } : { kind: 'lan-code', normalized };
}

function isTailscaleOrLoopbackIp(raw) {
  if (typeof raw !== 'string') return false;
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (!isIP(ip)) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (/^fd7a:115c:a1e0:/i.test(ip)) return true;
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}
const isPrivatePeerUrl = (url) => isTailscaleOrLoopbackIp(new URL(url).hostname.replace(/^\[|\]$/g, ''));

function tailscaleIP(value) {
  if (typeof value !== 'string' || value.includes('%')) return null;
  const ip = value.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  if (!isTailscaleOrLoopbackIp(ip) || ip === '127.0.0.1' || ip === '::1') return null;
  return isIP(ip) === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
}

function needsTunnel(peer) {
  if (!optionalOrigin(peer.url)) return false;
  const host = new URL(peer.url).hostname.replace(/^\[|\]$/g, '');
  return Boolean(tailscaleIP(host)) || host.endsWith('.ts.net');
}

function tunnelBlock(status) {
  // An unavailable CLI is not proof of an outage (e.g. background macOS hosts).
  if (status?.source !== 'cli' || status.connected) return null;
  return ({ installed_not_running: '本机 Tailscale 已停止。请打开 Tailscale 并连接，无需重新配对。',
    needs_login: '请在本机登录并连接 Tailscale，无需重新配对。',
    needs_approval: '本机正在等待 Tailscale 管理员批准，请批准后再试。' })[status.state] ?? null;
}

function networkFailure(err) {
  return err?.name === 'TimeoutError' || err?.networkFailure === true || (err instanceof TypeError && err.message === 'fetch failed');
}

const tailscaleBinaries = process.platform === 'darwin'
  ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
  : process.platform === 'win32'
    ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe']
    : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];

// Only the direct socket tuple and the local daemon are identity inputs. In
// particular, never use Host / Forwarded headers, DNS, or ranges as proof of
// identity. A loopback/Serve backend and interface-only fallback cannot prove
// this relationship and are intentionally unsupported by bootstrap.
export async function verifyBootstrapIdentity(req, { signal, quick = false } = {}) {
  const local = tailscaleIP(req.socket?.localAddress);
  const remote = tailscaleIP(req.socket?.remoteAddress);
  if (!local || !remote || local === remote || !Object.values(os.networkInterfaces()).some(rows =>
    rows?.some(entry => !entry.internal && tailscaleIP(entry.address) === local))) return null;
  const env = process.platform === 'darwin' ? { TAILSCALE_BE_CLI: '1' }
    : process.platform === 'win32' ? { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows' } : {};
  const run = async (bin, args) => {
    const { stdout } = await exec(bin, args, { signal, env, timeout: 2500, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  };
  for (const bin of tailscaleBinaries) {
    let status;
    try { status = await run(bin, ['status', '--json']); }
    catch (err) { if (err.code === 'ENOENT') continue; return null; }
    const self = status?.Self;
    if (status?.BackendState !== 'Running' || !nodeIdValid(self?.ID)
        || !Array.isArray(self.TailscaleIPs) || !self.TailscaleIPs.some(ip => tailscaleIP(ip) === local)) return null;
    let reply;
    try { reply = await run(bin, ['whois', '--json', remote]); }
    catch { return null; }
    const node = reply?.Node;
    if (!nodeIdValid(node?.StableID) || node.StableID === self.ID || !Array.isArray(node.Addresses)
        || !node.Addresses.some(address => {
          if (typeof address !== 'string') return false;
          const [ip, bits, extra] = address.split('/');
          return extra === undefined && bits === (isIP(remote) === 6 ? '128' : '32') && tailscaleIP(ip) === remote;
        })) return null;
    const identity = { nodeId: node.StableID, publisherNodeId: self.ID };
    if (!quick) return identity;
    const matches = Object.values(status.Peer ?? {}).filter(p => p?.ID === node.StableID && p.Online === true
      && Array.isArray(p.TailscaleIPs) && p.TailscaleIPs.includes(remote));
    if (matches.length !== 1 || self.Online === false) return null;
    const row = matches[0];
    return { ...identity, name: row.HostName || row.DNSName?.split('.')[0] || remote };
  }
  return null;
}

export function bootstrapOfferChallenge(challenge, token, publisherNodeId, receiverNodeId) {
  return createHash('sha256').update('DSH private repo bootstrap v1\0')
    .update(JSON.stringify([challenge, token, publisherNodeId, receiverNodeId])).digest('hex');
}

function broadcastTargets() {
  const targets = new Set(['255.255.255.255', '127.0.0.1']);
  for (const entries of Object.values(os.networkInterfaces())) for (const { family, address, netmask } of entries ?? []) {
    if (family !== 'IPv4' && family !== 4) continue;
    const mask = netmask?.split('.').map(Number);
    if (mask?.length === 4) targets.add(address.split('.').map((n, i) => Number(n) | (255 ^ mask[i])).join('.'));
  }
  return targets;
}

function udpMessage(buffer) {
  if (buffer.length > UDP_LIMIT) return null;
  try { return JSON.parse(buffer.toString('utf8')); } catch { return null; }
}

function clientMeta({ id, deviceId, name, platform, osLabel, createdAt, lastConnectedAt, url, bootstrap }) {
  return { id, deviceId, name, platform, osLabel, createdAt, lastConnectedAt, url, ...(bootstrap === undefined ? {} : { bootstrap }) };
}

export function encodePairingCode({ name, url, token, platform = process.platform }) {
  return `dsh-sync://${Buffer.from(JSON.stringify({ v: 1, name, url, token, platform })).toString('base64url')}`;
}
export function decodePairingCode(code) {
  const match = typeof code === 'string' && /^dsh-sync:\/\/([A-Za-z0-9_-]{1,16000})$/.exec(code.trim());
  let parsed;
  if (match) try { parsed = JSON.parse(Buffer.from(match[1], 'base64url')); } catch { /* handled below */ }
  if (parsed?.v !== 1 || !tokenValid(parsed.token)) throw fail('Invalid pairing code');
  return { name: parsed.name, url: peerUrl(parsed.url), token: parsed.token, platform: parsed.platform };
}

export function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}
export async function readJsonBody(stream, limit = LIMIT) {
  if (Number(stream.headers?.['content-length']) > limit) {
    stream.resume();
    throw fail('Request body exceeds limit', 413);
  }
  const chunks = [];
  let total = 0;
  const iterable = stream.iterator ? stream.iterator({ destroyOnReturn: false }) : stream;
  for await (const part of iterable) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    total += chunk.length;
    if (total > limit) {
      stream.resume?.();
      throw fail('Request body exceeds limit', 413);
    }
    chunks.push(chunk);
  }
  let value;
  try { value = total ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw fail('Invalid JSON'); }
  if (!object(value)) throw fail('Expected a JSON object');
  return value;
}

async function readJsonFile(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}
async function atomicJson(file, val) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(val, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } finally { await unlink(tmp).catch(() => {}); }
}

function configChanges(previous, patch) {
  if (!object(patch)) throw fail('Invalid configuration');
  const next = { ...previous };
  for (const name of ['deviceName', 'listenHost']) if (name in patch) {
    if (typeof patch[name] !== 'string' || !patch[name].trim() || patch[name].length > 255) throw fail(`Invalid ${name}`);
    next[name] = patch[name].trim();
  }
  for (const name of ['serverEnabled', 'autoSyncEnabled', 'keepAwake', 'tailscaleOnly']) if (name in patch) {
    if (typeof patch[name] !== 'boolean') throw fail(`Invalid ${name}`);
    next[name] = patch[name];
  }
  for (const name of ['listenPort', 'discoveryPort']) if (name in patch) {
    if (!Number.isInteger(patch[name]) || patch[name] < 1 || patch[name] > 65535) throw fail(`Invalid ${name}`);
    next[name] = patch[name];
  }
  if ('autoSyncIntervalMinutes' in patch) {
    if (!Number.isFinite(patch.autoSyncIntervalMinutes)) throw fail('Invalid autoSyncIntervalMinutes');
    next.autoSyncIntervalMinutes = Math.max(1, Math.min(1440, Math.round(patch.autoSyncIntervalMinutes)));
  }
  for (const [name, keys] of Object.entries({ scopes: kinds, skillOptions: ['includeSymlinks'], modelFilter: ['excludeLocalModels', 'includeMagpieGateway'] })) {
    if (!(name in patch)) continue;
    if (!object(patch[name])) throw fail(`Invalid ${name}`);
    next[name] = { ...previous[name] };
    for (const key of keys) if (key in patch[name]) {
      if (typeof patch[name][key] !== 'boolean') throw fail(`Invalid ${name}.${key}`);
      next[name][key] = patch[name][key];
    }
  }
  if (object(patch.modelFilter) && 'excludePatterns' in patch.modelFilter) {
    const patterns = patch.modelFilter.excludePatterns;
    if (!Array.isArray(patterns) || patterns.length > 200 || patterns.some(x => typeof x !== 'string' || x.length > 128)) throw fail('Invalid model filter patterns');
    next.modelFilter.excludePatterns = [...new Set(patterns.map(x => x.trim()).filter(Boolean))];
  }
  if ('pluginSync' in patch) {
    const row = patch.pluginSync;
    if (!object(row) || (row.sourcePeerId !== '' && !idValid(row.sourcePeerId)) || !Array.isArray(row.bundles)
      || row.bundles.length > MAX_PLUGIN_SELECTION || row.bundles.some(name => !isValidPluginBundleName(name))
      || ('syncVersions' in row && typeof row.syncVersions !== 'boolean')) {
      throw fail('Invalid trusted plugin list or source device');
    }
    next.pluginSync = { sourcePeerId: row.sourcePeerId, bundles: [...new Set(row.bundles)],
      syncVersions: Boolean(row.sourcePeerId && (row.syncVersions ?? (previous.pluginSync.sourcePeerId === row.sourcePeerId && previous.pluginSync.syncVersions))) };
  }
  if ('packageUpdates' in patch) {
    try { next.packageUpdates = normalizeUpdateConfig(patch.packageUpdates); }
    catch (err) { throw fail(errText(err)); }
  }
  if ('bootstrap' in patch) {
    const spec = patch.bootstrap;
    if (!object(spec) || Object.keys(spec).length !== 1 || !Array.isArray(spec.allowedNodeIds)
        || spec.allowedNodeIds.length > MAX_BOOTSTRAP_NODES || spec.allowedNodeIds.some(id => !nodeIdValid(id))
        || new Set(spec.allowedNodeIds).size !== spec.allowedNodeIds.length) throw fail('Invalid bootstrap Tailscale node allowlist');
    if (spec.allowedNodeIds.length && (next.packageUpdates.mode !== 'publish' || next.packageUpdates.transport !== 'github')) {
      throw fail('Configure a GitHub publisher before authorizing bootstrap nodes');
    }
    next.bootstrap = { allowedNodeIds: [...spec.allowedNodeIds].sort() };
  } else if (['mode', 'transport', 'repository'].some(key => previous.packageUpdates[key] !== next.packageUpdates[key])) {
    // Authorizations for one publication do not carry into the next repository.
    next.bootstrap = { allowedNodeIds: [] };
  }
  if ('workspaceMappings' in patch) {
    if (!Array.isArray(patch.workspaceMappings) || patch.workspaceMappings.length > 500) throw fail('Invalid workspace mappings');
    const used = new Set();
    next.workspaceMappings = patch.workspaceMappings.map(row => {
      if (!object(row) || !idValid(row.key) || used.has(row.key) || typeof row.localPath !== 'string' || !path.isAbsolute(row.localPath) || row.localPath.includes('\0')) throw fail('Workspace mapping needs a unique key and an absolute local path');
      used.add(row.key);
      return { key: row.key, localPath: path.normalize(row.localPath), label: typeof row.label === 'string' ? row.label.slice(0, 255) : row.key };
    });
  }
  return next;
}

function validateSkill(root, relPath) {
  if (!['dsh', 'agents'].includes(root) || typeof relPath !== 'string' || !isValidRelativePosixPath(relPath)) throw fail('Invalid skill path');
}

export function createSyncEngine(ctx, updateTestOptions) {
  const dir = resolveSyncStateDir();
  const tailscale = createTailscaleManager({ pluginRootDir: PLUGIN_ROOT_DIR });
  const privateStatus = updateTestOptions?.tunnelStatus ?? tailscale.getStatus;
  async function tunnelStatus() {
    const status = await privateStatus();
    if (!status) return status;
    const { selfNodeId, onlinePeers, ...rest } = status;
    if (!Array.isArray(onlinePeers)) return rest;
    return { ...rest, onlinePeers: onlinePeers.map(({ nodeId, dnsName, ...visible }) => visible) };
  }
  const tunnelPresent = updateTestOptions?.tunnelPresent ?? hasTailscaleTunnel;
  const waitingForTunnel = new Set();
  const summaryCache = new Map();
  const delayedSessions = new Map();
  const backoff = createLegacyBackoff();
  let recoveryTimer;
  const configFile = path.join(dir, 'config.json');
  const historyFile = path.join(dir, 'history.json');
  const secretsFile = path.join(dir, 'secrets.json');
  const dshHome = resolveDshHome();
  const agentsHome = resolveAgentsHome();
  const service = (key) => ctx.get?.(key);
  const lifetime = new AbortController();
  const chunks = createChunkTransport(lifetime.signal);
  let chunkGeneration = 0;
  const lanes = new Map();
  let applyingModels = false;
  const changes = createChangeSync({ ctx, homes: [dshHome, agentsHome], getConfig: () => config,
    blocked: () => lifetime.signal.aborted || updates.isApplying() || (syncing.active && !lanes.size),
    applyingModels: () => applyingModels, execute: autoPeer, delay: updateTestOptions?.changeDelayMs });
  let config = defaults();
  let bootstrapFresh = false;
  let secrets = { serverToken: null, peerTokens: {}, clientTokens: {} };
  let history = [];
  let server, timer, updateTimer, forgetLive, runningVersion, ready, serverError = null;
  let activePairing, discoverySocket, discoveryWarning = null, caffeinateChild, activityTimer;
  const clientActivity = new Map();
  let syncing = idle();
  let queue = Promise.resolve();
  let transferWrites = Promise.resolve();
  let storageFallback = false;
  let transientMeta;
  let bootstrapLookups = 0;
  const resolveBootstrapIdentity = updateTestOptions?.bootstrapIdentity ?? verifyBootstrapIdentity;
  const hostPlatform=updateTestOptions?.mailPlatform ?? process.platform;
  const picker = createDevicePicker({ config: () => config, getStatus: privateStatus, signal: lifetime.signal,
    normalizePairingInput, claim: pairWithCode });
  const quickTest = updateTestOptions?.quickConnect;
  const quickReady = quickTest?.ready ?? (() => Boolean(config.serverEnabled && config.listenPort === PEER_PORT
    && server?.listening && !serverError && !bootstrapFresh && !lifetime.signal.aborted && !updates.isApplying()));
  const quick = createQuickConnect({ config: () => config, device, port: PEER_PORT, signal: lifetime.signal,
    ready: quickReady, resolveTarget: picker.resolveTarget,
    identify: req => resolveBootstrapIdentity(req, { signal: lifetime.signal, quick:true }),
    readJsonBody, freshToken, request: quickTest?.request ?? requestInvitation,
    commit: (target, incoming, outgoing, check) => exclusive(async () => {
      check();
      if (!quickReady() || !target.deviceId || target.deviceId === config.deviceId || incoming === outgoing
          || ![incoming, outgoing].every(token => /^dshs_[0-9a-f]{32}$/.test(token))
          || [secrets.serverToken, ...Object.values(secrets.peerTokens), ...Object.values(secrets.clientTokens)]
            .some(token => token === incoming || token === outgoing)) throw fail('设备状态已更改。', 409);
      assertUnpaired(target);
      const { peer } = await storePairing(target, incoming, outgoing);
      return { id: peer.id, deviceId: peer.deviceId, name: peer.name };
    }),
    // A late cancellation must never drop a replacement pair or a new grant.
    rollback: (created, incoming, outgoing) => exclusive(async () => {
      const peer = config.peers.find(p => p.id === created.id && p.deviceId === created.deviceId);
      const client = peer?.mailPair && config.authorizedClients.find(c => c.mailPair === peer.mailPair && c.deviceId === peer.deviceId);
      if (!peer || !client || client.management || client.bootstrap || peer.receiverBootstrap || client.url !== peer.url
          || secrets.peerTokens[peer.id] !== outgoing || secrets.clientTokens[client.id] !== incoming) return false;
      await saveConfig({ ...config, peers: config.peers.filter(p => p !== peer), authorizedClients: config.authorizedClients.filter(c => c !== client) });
      delayedSessions.delete(peer.id); backoff.forget(peer.id); clientActivity.delete(client.id);
      restartTimer();
      await discardFreshTokens(peer, client, incoming, outgoing);
      return true;
    }) });

  function requestInvitation(ip, body) {
    if (!quickReady() || isIP(ip) !== 4 || tailscaleIP(ip) !== ip) throw fail('私网连接未就绪。', 403);
    const bytes = Buffer.from(JSON.stringify(body));
    if (bytes.length > 8192) throw fail('请求过大。', 413);
    // The OS routes a literal tailnet IP. Never use browser cookies, DNS,
    // redirects, a system HTTP proxy or a remote-supplied return address.
    return new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: ip, port: PEER_PORT, method: 'POST', path: `${API}/pair/invite`,
        agent: false, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10000)]),
        headers: { 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
        if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0] !== 'application/json') {
          res.destroy();
          // rc.1 peers reject an unknown unauthenticated pairing endpoint with 401.
          return reject(fail('请检查对端版本。', res.statusCode === 401 && body.kind === 'offer' ? 404 : res.statusCode || 502));
        }
        readJsonBody(res, 8192).then(resolve, reject);
      });
      req.once('error', reject);
      req.end(bytes);
    });
  }
  function assertUnpaired({ deviceId, url }) {
    if ([...config.peers, ...config.authorizedClients].some(row => (deviceId && row.deviceId === deviceId)
        || (url && optionalOrigin(row.url) === url))) throw fail('该设备已连接，请刷新设备列表。', 409);
  }
  function invitations() {
    const { incoming, outgoing } = quick.list();
    return { ok: true, incoming, outgoing: outgoing.map(invite => ({ ...invite,
      link: `http://127.0.0.1:3080/#dsh-connect=${invite.id}` })),
      scopes: { ...config.scopes }, autoSyncEnabled: config.autoSyncEnabled };
  }
  async function invite(body) {
    await start();
    if (!body || Object.keys(body).length !== 2 || !Object.hasOwn(body,'action') || !Object.hasOwn(body,'id')) throw fail('请选择设备。', 400);
    const result = await quick.action(body);
    if (body.action === 'accept' && result.peer?.id && config.autoSyncEnabled && config.scopes.sessions && !syncing.active) {
      void syncPeer(result.peer.id, { scope: 'sessions' }).catch(() => {});
    }
    return { ok: true, id: result.id, invitations: invitations() };
  }
  async function screenEntry(input, { local = false, inline = false } = {}) {
    await start();
    const status = await privateStatus();
    const screen = createScreenEntry({ signal: lifetime.signal, config: () => config, getStatus: () => status });
    const result = await screen(input);
    if (!local) return result;
    if (inline && input.self !== true && await supportsInline({ url:result.url, status, signal:lifetime.signal })) {
      const checked = await screen(input);
      if (checked.url !== result.url) throw fail('屏幕地址已变化，请重试。',409);
      return { ...checked, inline:true };
    }
    const { url: selfUrl } = await screen({ self: true });
    const deskUrl = await deskEntry({ url: result.url, selfUrl, self: input.self === true, signal: lifetime.signal });
    await screen(input); // Re-check revocation after the asynchronous loopback lookup.
    return deskUrl ? { ...result, deskUrl } : result;
  }
  // Keep the transport identity independent from public metadata/status,
  // sync scopes, legacy server tokens, and the user-controlled peer name.
  function mailGrant(deviceId) {
    if (!idValid(deviceId) || deviceId === config.deviceId || lifetime.signal.aborted) return null;
    const cs = config.authorizedClients.filter(x=>x.deviceId===deviceId), ps = config.peers.filter(x=>x.deviceId===deviceId);
    if (cs.length > 1 || ps.length > 1) return null;
    const c = cs[0], p = ps[0];
    const uniqueToken = (rows,id) => {
      const v = rows && Object.hasOwn(rows,id) && rows[id];
      // All device-specific tokens minted by both existing pairing paths have
      // 128 random bits. A hand-entered password/legacy token is not a pair.
      return typeof v === 'string' && /^dshs_[a-f0-9]{32}$/.test(v) && v !== secrets.serverToken && Object.values(rows).filter(x=>x===v).length===1 ? v : null;
    };
    const incoming = c && uniqueToken(secrets.clientTokens,c.id), outgoing = p && uniqueToken(secrets.peerTokens,p.id);
    if (p && (!outgoing || p.enabled !== true || !mailOrigin(p.url))) return null;
    if (c && !incoming) return null;
    const ci = c?.bootstrap, po = p?.receiverBootstrap;
    if (ci !== undefined || po !== undefined) {
      if (storageFallback || (c && p)) return null;
      if (ci !== undefined && (!nodeIdValid(ci?.nodeId) || !nodeIdValid(ci.publisherNodeId) || !config.bootstrap.allowedNodeIds.includes(ci.nodeId)
          || ci.repository !== config.packageUpdates.repository || config.packageUpdates.mode !== 'publish' || config.packageUpdates.transport !== 'github')) return null;
      if (po !== undefined && (!nodeIdValid(po?.nodeId) || !nodeIdValid(po.receiverNodeId))) return null;
    } else if (!c || (!p && c.url != null) || (p && (c.url == null || p.mailPair !== c.mailPair))) {
      // Manual/legacy tokens lack a per-client pairing. A full short-code
      // pair that lost either half is revoked; only an original incoming-only
      // claim (client advertised no return address) works without a peer row.
      return null;
    }
    const generation = digest(JSON.stringify(['dsh/mail/grant/v1',config.deviceId,deviceId,c?.id,incoming,ci?.nodeId,ci?.publisherNodeId,ci?.repository,
      p?.id,outgoing,p?.url,p?.mailEpoch,p?.mailPair,c?.mailPair,p?.mailOutgoingOnly,po?.nodeId,po?.receiverNodeId])).toString('hex');
    // Legacy rows have no common pair marker. Requiring knowledge of BOTH
    // directional tokens for a duplex pair prevents stale incoming/outgoing
    // rows for the same claimed device ID being spliced into a mail identity.
    const duplex = c && p && !p.mailOutgoingOnly;
    const wireKey = (a,b) => duplex ? digest(JSON.stringify(['dsh/mail/duplex/v1',a,b])).toString('hex') : a;
    return { generation, incoming:p?.mailOutgoingOnly ? null : wireKey(incoming,outgoing), outgoing:wireKey(outgoing,incoming), url:p?.url, incomingPin:ci, outgoingPin:po, name:p?.name || c?.name || deviceId };
  }
  function mailDevices() {
    return [...new Set([...config.peers,...config.authorizedClients].map(row=>row.deviceId))].flatMap(deviceId=>{
      const g=mailGrant(deviceId); return g ? [{deviceId,name:g.name}] : [];
    });
  }
  function setupDevices() {
    // Discovery narrows candidate devices; pairing proof and proof of the
    // shared intent, not a display name or a self-reported OS, grant access.
    return mailDevices().map(row=>{
      const c=config.authorizedClients.find(x=>x.deviceId===row.deviceId),p=config.peers.find(x=>x.deviceId===row.deviceId);
      const hints=[c?.platform,p?.lastSeenPlatform].filter(Boolean);
      return {...row,generation:mailGrant(row.deviceId).generation,platform:hints.every(x=>x===hints[0])?hints[0]:undefined};
    });
  }
  const mailSessions = createMailSessions(ctx);
  const mailBox = createMailBox({dir,self:()=>config.deviceId,pairing:id=>mailGrant(id)?.generation ?? null,deliver:(...args)=>mailSessions.deliver(...args),
    kick:id=>mailTransport.kick(id),signal:lifetime.signal});
  const mailTransport = createMailTransport({self:()=>config.deviceId,grant:mailGrant,devices:mailDevices,box:mailBox,readJson:readJsonBody,
    signal:lifetime.signal,fetcher:updateTestOptions?.mailFetch,
    async inboundIdentity(req,g) {
      const who = await resolveBootstrapIdentity(req,{signal:lifetime.signal});
      return config.serverEnabled && nodeIdValid(who?.nodeId) && nodeIdValid(who.publisherNodeId) && who.nodeId !== who.publisherNodeId && (!g.incomingPin
        || (who.nodeId===g.incomingPin.nodeId && who.publisherNodeId===g.incomingPin.publisherNodeId));
    },
    async outboundIdentity(origin,g) {
      if (g.outgoingPin) return checkBootstrapPublisher(origin,g.outgoingPin);
      if (updateTestOptions?.mailPeerCheck) return await updateTestOptions.mailPeerCheck(origin) === true;
      return checkTailnetDestination(origin);
    },
  });
  const mail = {
    async identity() { await start(); return {deviceId:config.deviceId,name:config.deviceName}; },
    async devices() { await start(); return mailDevices(); },
    async refresh(deviceId) { await start(); return mailTransport.refresh(deviceId); },
    async setup(args,owner) { await start();return autoMail.setup(args,owner); },
    ...Object.fromEntries(['status','offer','prepareAccept','accept','send','reply','close'].map(method=>[method,async input=>{
      await start(); lifetime.signal.throwIfAborted();
      if (!['status','close'].includes(method) && !await mailSessions.eligible(input?.localSessionId)) throw fail('Local session unavailable',403);
      return mailBox[method](input);
    }])),
  };
  const updateRoot = updateTestOptions?.packageDir ?? PLUGIN_ROOT_DIR;
  const updates = createUpdateChannel({ dir, packageDir: updateRoot, getConfig: () => config.packageUpdates,
    getPeers: () => config.peers, getHmr: () => service('hmr'), getRunningVersion: () => runningVersion, signal: lifetime.signal,
    getGithubToken: async (repository, role) => {
      const record = await service('credentials')?.readRecord?.(githubUpdateCredentialKey(repository, role));
      return record?.kind === 'api-key' ? record.key : undefined;
    },
    canInstall: () => !syncing.active && !updateTestOptions?.isScreenBusy?.(), ...updateTestOptions, readOffer: async (peer, version) => {
      const info = await probe(peer);
      if (info.signedUpdates !== true) throw new Error('The paired publisher does not offer updates over this connection');
      return remote(peer, `signed-release?${new URLSearchParams({ version })}`, undefined, true, MAX_RELEASE_WIRE_BYTES + 128);
    } });
  const autoMail=createMailSetup({box:mailBox,identity:()=>({deviceId:config.deviceId,name:config.deviceName,platform:hostPlatform}),devices:setupDevices,
    refresh:id=>mailTransport.refresh(id),eligible:id=>mailSessions.eligible(id),signal:lifetime.signal,
    sendProbe:(tuple,text,expected)=>mailBox.send({...tuple,text,probeExpected:expected}),
    checkVersion:updateTestOptions?.mailVersionCheck ?? (({signal})=>checkMailVersion({running:()=>runningVersion,
      installed:async()=>JSON.parse(await readFile(path.join(updateRoot,'package.json'),'utf8')).version,config:()=>config.packageUpdates,updates,signal})),
  });
  const exclusive = (fn) => {
    const pending = queue.then(() => { lifetime.signal.throwIfAborted(); return fn(); });
    queue = pending.catch(() => {});
    return pending;
  };
  const exclusiveTransferWrite = (fn) => {
    const pending = transferWrites.then(() => { lifetime.signal.throwIfAborted(); return fn(); });
    transferWrites = pending.catch(() => {});
    return pending;
  };
  const sessionOptions = () => ({ dshHome, agents: service('agents'), workspaceRegistry: service('workspaceRegistry'), workspaceMappings: config.workspaceMappings, attachmentStore: service('attachments') });
  const sessions = createSessionManagement({ dir, getOptions: sessionOptions, signal: lifetime.signal });
  // Invalidate both directions of retained chunk checkpoints, even across a
  // trash/restore cycle. Never hold the transfer write queue over the network.
  const sessionEpoch = new Map(), managing = new Set();
  const epoch = id => sessionEpoch.get(id) ?? 0;
  const blockedSession = id => managing.has(id) || sessions.blocked(id);
  function checkSession(id, expected) {
    if (blockedSession(id)) throw fail('Session unavailable', 404);
    if (expected !== undefined && expected !== epoch(id)) throw fail('Session changed during transfer', 409);
  }
  const management = createManagementTransport({ config: () => config, secrets: () => secrets, saveConfig, exclusive,
    serialize: exclusiveTransferWrite, remote, readJsonBody, idValid, optionalOrigin, privateIp: isTailscaleOrLoopbackIp,
    signal: lifetime.signal, sessions, invalidate(id, pending) {
      sessionEpoch.set(id, epoch(id) + 1);
      if (pending) managing.add(id); else managing.delete(id);
    } });
  const deviceFile = path.join(dir, 'session-devices.json');
  const sessionDevices = createSessionDevices({ getConfig: () => config, signal: lifetime.signal,
    load: () => readJsonFile(deviceFile, null), save: value => atomicJson(deviceFile, value),
    scan: () => scanLocalSessions({ ...sessionOptions(), blockedSession, summaryCache, includeFacts: true }) });
  const skillOptions = () => ({ dshHome, agentsHome, includeSymlinks: config.skillOptions.includeSymlinks });
  const modelOptions = () => ({ settings: service('settings'), agentDefaultModel: service('agentDefaultModel'), filterConfig: config.modelFilter });
  const sessionScan = (withAttachments = false, selectedIds, includeFacts) => scanLocalSessions({ ...sessionOptions(), blockedSession, withAttachments, selectedIds, includeFacts });
  const skillScan = () => scanLocalSkills(skillOptions());
  async function saveConfig(value) {
    const next = management.prune(value);
    await atomicJson(configFile, next);
    if (config.serverEnabled !== next.serverEnabled || config.listenPort !== next.listenPort || config.listenHost !== next.listenHost || config.tailscaleOnly !== next.tailscaleOnly
      || config.autoSyncEnabled !== next.autoSyncEnabled || kinds.some(k => config.scopes[k] !== next.scopes[k])) quick.clear();
    // Don't retain resumable content across a revocation. A disabled scope
    // may have been enabled again by the time an old request finishes.
    if ((config.serverEnabled && !next.serverEnabled) || (config.scopes.sessions && !next.scopes.sessions)
        || config.authorizedClients.some(c => !next.authorizedClients.some(n => n.id === c.id && n.deviceId === c.deviceId
          && n.mailPair === c.mailPair && (!c.management || n.management?.grant === c.management.grant)))
        || config.peers.some(p => !next.peers.some(n => n.id === p.id && n.deviceId === p.deviceId && n.url === p.url
          && n.enabled === p.enabled && n.mailPair === p.mailPair && n.mailEpoch === p.mailEpoch))) {
      chunkGeneration++;
      chunks.clear();
    }
    config = next;
  }

  async function changeSecrets(update, { requireProtected = false } = {}) {
    const credentials = service('credentials');
    const protectedOnly = requireProtected || config.authorizedClients.some(client=>client.bootstrap!==undefined)
      || config.peers.some(peer=>peer.receiverBootstrap!==undefined);
    if (!storageFallback && credentials?.modifyRecord) {
      try {
        const record = await credentials.modifyRecord(TOKEN_KEY, async (current) => ({ kind: 'grant', payload: update(current?.kind === 'grant' && object(current.payload) ? current.payload : secrets) }));
        if (record?.kind !== 'grant' || !object(record.payload)) throw new Error('Credential record unavailable');
        secrets = record.payload;
        // A prior outage may have left a newer local record; remove it only after migration succeeds.
        await unlink(secretsFile).catch(() => {});
        return;
      } catch {
        if (protectedOnly) throw fail('Protected scoped pairing storage unavailable',503);
        storageFallback = true;
      }
    }
    if (protectedOnly) throw fail('Protected scoped pairing storage unavailable',503);
    const value = update(secrets);
    await atomicJson(secretsFile, value);
    secrets = value;
  }

  function device() { return { id: config.deviceId, name: config.deviceName, platform: hostPlatform, osLabel: deviceOsLabel(), hostname: os.hostname() }; }
  function hello() { return { ok: true, protocol: 1, deviceId: config.deviceId, deviceName: config.deviceName, platform: hostPlatform, osLabel: deviceOsLabel(), hostname: os.hostname(), scopes: { ...config.scopes }, pluginVersion: runningVersion,
    updateMode: config.packageUpdates.mode, capabilities: { sessionAttachments: Boolean(service('attachments')), pluginSelection: Boolean(service('pluginManager')), signedUpdates: config.packageUpdates.mode === 'publish' && config.packageUpdates.transport === 'peer',
      pluginEnrollment: config.packageUpdates.mode === 'publish' && config.packageUpdates.transport === 'github' && config.scopes.plugins && !config.pluginSync.sourcePeerId } }; }

  function currentCode() {
    if (activePairing?.expiresAt <= Date.now()) activePairing = undefined;
    return activePairing;
  }
  function makeCode() {
    const normalized = Array.from(randomBytes(8), n => PAIR_ALPHABET[n & 31]).join('');
    const createdAt = Date.now();
    const code = `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
    activePairing = { code, normalized, hashHex: digest(normalized).toString('hex'), createdAt, expiresAt: createdAt + PAIR_TTL, attempts: 0 };
    return { code, expiresAt: activePairing.expiresAt };
  }
  async function createOrRefreshPairingCode() { await start(); lifetime.signal.throwIfAborted(); return makeCode(); }
  function clearPairingCode() { activePairing = undefined; }

  function markClientActivity(id) {
    clientActivity.set(id, Date.now());
    activityTimer ??= setTimeout(() => {
      activityTimer = undefined;
      void exclusive(async () => {
        const pending = new Map(clientActivity);
        await saveConfig({ ...config, authorizedClients: config.authorizedClients.map(row => pending.has(row.id)
          ? { ...row, lastConnectedAt: Math.max(row.lastConnectedAt, pending.get(row.id)) } : row) });
        for (const [id, time] of pending) if (clientActivity.get(id) === time) clientActivity.delete(id);
      }).catch(() => {});
    }, 500);
    activityTimer.unref?.();
  }

  // Called under the config/credential write queue; never hold it across a network request.
  async function discardFreshTokens(peer, client, incoming, outgoing) {
    await changeSecrets(current => {
      const peerTokens = { ...current.peerTokens }, clientTokens = { ...current.clientTokens };
      if (peer && peerTokens[peer.id] === outgoing) delete peerTokens[peer.id];
      if (clientTokens[client.id] === incoming) delete clientTokens[client.id];
      return { ...current, peerTokens, clientTokens };
    });
  }
  async function storePairing(remoteDevice, incomingToken, outgoingToken, mailOutgoingOnly=false) {
    const { deviceId, name, platform, osLabel, url } = remoteDevice;
    const now = Date.now();
    const oldClient = config.authorizedClients.find(x => x.deviceId === deviceId);
    if (oldClient?.bootstrap !== undefined) throw fail('Device already has a scoped bootstrap grant', 409);
    const mailPair=randomUUID();
    const client = { id: oldClient?.id ?? randomUUID(), deviceId, name, platform, osLabel, createdAt: oldClient?.createdAt ?? now, lastConnectedAt: now, url, mailPair };
    const authorizedClients = [...config.authorizedClients.filter(x => x.deviceId !== deviceId), client];
    const previous = outgoingToken && (config.peers.find(p => p.deviceId === deviceId) ?? config.peers.find(p => p.url === url));
    const peer = outgoingToken ? { id: previous?.id ?? randomUUID(), deviceId, name, url, enabled: previous?.enabled ?? true, mailPair, ...(mailOutgoingOnly && {mailOutgoingOnly:true}),
      lastStatus: 'ok', lastSeenPlatform: platform, lastSeenOsLabel: osLabel, lastSyncAt: previous?.lastSyncAt ?? null, lastError: null } : null;
    const replaced = peer ? config.peers.filter(x => x.id !== peer.id && (x.deviceId === deviceId || x.url === url)) : [];
    await changeSecrets(current => {
      const clientTokens = { ...current.clientTokens };
      for (const old of config.authorizedClients) if (old.deviceId === deviceId) delete clientTokens[old.id];
      clientTokens[client.id] = incomingToken;
      const peerTokens = { ...current.peerTokens };
      for (const old of replaced) delete peerTokens[old.id];
      if (peer) peerTokens[peer.id] = outgoingToken;
      return { ...current, clientTokens, peerTokens };
    });
    try {
      await saveConfig({ ...config, authorizedClients, peers: peer
        ? [...config.peers.filter(x => x.id !== peer.id && !replaced.includes(x)), peer] : config.peers });
    } catch (error) {
      if (!oldClient && !previous && !replaced.length) await discardFreshTokens(peer,client,incomingToken,outgoingToken);
      throw error;
    }
    if (peer) restartTimer();
    return { client, peer };
  }

  async function claimPairing(req) {
    let body;
    try { body = await readJsonBody(req, 16 * 1024); } catch (err) {
      await exclusive(() => { if (config.serverEnabled) rejectPairingAttempt(); });
      throw err;
    }
    return exclusive(async () => {
      const pairing = config.serverEnabled && currentCode();
      if (!pairing) throw fail('No active pairing code', 401);
      const { client, code } = body;
      let parsed;
      try { parsed = normalizePairingInput(code); } catch { /* count invalid codes */ }
      if (parsed?.kind !== 'lan-code' || !timingSafeEqual(digest(parsed.normalized), digest(pairing.normalized))
          || !object(client) || !idValid(client.deviceId) || client.deviceId === config.deviceId) rejectPairingAttempt();
      clearPairingCode();
      const token = freshToken();
      const url = optionalOrigin(client.url);
      const stored = await storePairing({ deviceId: client.deviceId, name: boundedText(client.deviceName, 255) ?? client.deviceId,
        platform: boundedText(client.platform, 32), osLabel: boundedText(client.osLabel, 128), url }, token,
      url && tokenValid(client.returnToken) ? client.returnToken : null);
      const { hostname, ...info } = device();
      return { ok: true, token, clientId: stored.client.id, device: { ...info, port: config.listenPort } };
    });
  }
  function rejectPairingAttempt() {
    const pairing = currentCode();
    if (pairing && ++pairing.attempts >= 8) clearPairingCode();
    throw fail('Invalid or expired pairing code', 401);
  }

  const bootstrapPublisher = repository => config.serverEnabled && config.scopes.plugins && config.scopes.skills
    && !config.pluginSync.sourcePeerId && config.packageUpdates.mode === 'publish'
    && config.packageUpdates.transport === 'github' && config.packageUpdates.repository === repository;

  async function authenticateBootstrap(req) {
    if (!config.bootstrap.allowedNodeIds.length) throw fail('Bootstrap is not enabled', 403);
    if (bootstrapLookups >= MAX_BOOTSTRAP_LOOKUPS) throw fail('Bootstrap identity lookup is busy', 503);
    bootstrapLookups++;
    try {
      const identity = await resolveBootstrapIdentity(req, { signal: lifetime.signal });
      if (!nodeIdValid(identity?.nodeId) || !nodeIdValid(identity.publisherNodeId) || identity.nodeId === identity.publisherNodeId
          || !config.bootstrap.allowedNodeIds.includes(identity.nodeId)) throw fail('Authorized Tailscale node required', 403);
      return identity;
    } finally { bootstrapLookups--; }
  }

  async function claimBootstrap(req) {
    if (req.headers.origin || req.headers['sec-fetch-site']
        || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw fail('Bootstrap requires a direct JSON request', 403);
    const allowlist = config.bootstrap;
    const updatesPolicy = config.packageUpdates;
    const policy = config.pluginSync;
    const identity = await authenticateBootstrap(req);
    const body = await readJsonBody(req, 4096);
    const { repository, deviceId, deviceName, challenge } = body;
    let canonical;
    try { canonical = normalizeEnrollmentRepository(repository); } catch { /* rejected below */ }
    if (Object.keys(body).length !== 4 || !canonical || repository !== canonical || !idValid(deviceId)
        || typeof deviceName !== 'string' || !deviceName.trim() || deviceName.length > 255 || /[\x00-\x1f\x7f]/.test(deviceName)
        || !bootstrapChallengeValid(challenge)) throw fail('Invalid bootstrap request');
    return exclusive(async () => {
      if (config.bootstrap !== allowlist || config.packageUpdates !== updatesPolicy || config.pluginSync !== policy
          || !bootstrapPublisher(repository) || !config.bootstrap.allowedNodeIds.includes(identity.nodeId)) throw fail('Publisher bootstrap policy changed or does not match', 403);
      if (deviceId === config.deviceId || config.peers.some(peer => peer.deviceId === deviceId)) throw fail('Bootstrap device identity conflicts with an existing device', 409);
      const matches = config.authorizedClients.filter(row => row.deviceId === deviceId || row.bootstrap?.nodeId === identity.nodeId);
      const existing = matches[0];
      if (matches.length > 1 || (existing && (existing.deviceId !== deviceId || existing.bootstrap?.nodeId !== identity.nodeId
          || existing.bootstrap?.publisherNodeId !== identity.publisherNodeId || existing.bootstrap?.repository !== repository))) {
        throw fail('Bootstrap device identity conflicts with an existing grant', 409);
      }
      const token = existing ? secrets.clientTokens[existing.id] : freshToken();
      if (!tokenValid(token)) throw fail('Existing bootstrap grant is unavailable; ask the publisher owner to review it', 409);
      const bundles = (await collectPluginSelection(service('pluginManager'), policy.bundles)).map(row => row.name);
      if (!bundles.length) throw fail('Publisher has no bootstrappable plugin selection', 409);
      const signingPath = path.join(dir, 'package-update-signing-key.json');
      const signingRecord = await readJsonFile(signingPath, null);
      const publicKey = signingRecord?.publicKey;
      try { releaseKeyFingerprint(publicKey); } catch { throw fail('Publisher signing is not ready', 503); }
      const boundChallenge = bootstrapOfferChallenge(challenge, token, identity.publisherNodeId, identity.nodeId);
      const offer = await updates.attestEnrollment({ repository, deviceId: config.deviceId, receiverDeviceId: deviceId, challenge: boundChallenge, bundles });
      if (!offer) throw fail('Publisher signing is not ready', 503);
      try { verifyEnrollmentOffer(offer, { repository, deviceId: config.deviceId, receiverDeviceId: deviceId, challenge: boundChallenge, publicKey }); }
      catch { throw fail('Publisher signing key changed', 409); }
      const now = Date.now();
      const clientId = existing?.id ?? randomUUID();
      if (!existing) {
        const client = { id: clientId, deviceId, name: deviceName.trim(), createdAt: now, lastConnectedAt: now,
          bootstrap: { nodeId: identity.nodeId, publisherNodeId: identity.publisherNodeId, repository } };
        await changeSecrets(current => ({ ...current, clientTokens: { ...current.clientTokens, [clientId]: token } }), {requireProtected:true});
        await saveConfig({ ...config, authorizedClients: [...config.authorizedClients, client] });
      }
      const { id, name, platform, osLabel } = device();
      return { ok: true, token, clientId, nodeId: identity.publisherNodeId, receiverNodeId: identity.nodeId, publicKey,
        device: { id, name, platform, osLabel, port: config.listenPort }, offer };
    });
  }

  function bootstrapGrantCurrent(client, authorization) {
    const grant = client.bootstrap;
    return nodeIdValid(grant?.nodeId) && nodeIdValid(grant?.publisherNodeId) && bootstrapPublisher(grant.repository)
      && config.bootstrap.allowedNodeIds.includes(grant.nodeId)
      && config.authorizedClients.some(row => row.id === client.id && row.deviceId === client.deviceId && row.bootstrap === grant)
      && tokenValid(secrets.clientTokens[client.id])
      && timingSafeEqual(authorization, digest(`Bearer ${secrets.clientTokens[client.id]}`));
  }

  async function localModels(persist) {
    return exclusive(async () => {
      const snapshot = await collectLocalModelConfig(modelOptions());
      const last = config.modelConfigMeta;
      if (snapshot.hash === last.lastHash) return { ...snapshot, updatedAt: last.updatedAt };
      const meta = transientMeta?.lastHash === snapshot.hash ? transientMeta : { lastHash: snapshot.hash, updatedAt: Date.now() };
      transientMeta = meta;
      if (persist) await saveConfig({ ...config, modelConfigMeta: meta });
      return { ...snapshot, updatedAt: meta.updatedAt };
    });
  }
  async function localManifest(scopes, persist = true, withAttachments = false, selectedIds, includeFacts = false) {
    const [ss, sk, models] = await Promise.all([
      scopes.sessions ? sessionScan(withAttachments, selectedIds, includeFacts) : null, scopes.skills ? skillScan() : null, scopes.models ? localModels(persist) : null,
    ]);
    return { sessions: ss?.sessions.filter(row => !blockedSession(row.id)).map(row => ({ ...row, epoch: epoch(row.id),
      ...(sessions.protectedFlags(row.id) && { protectedFlags: true, archived: undefined, pinned: undefined }) })), skills: sk?.files, models };
  }
  const sessionMeta = ({ id, workspaceKey, workspaceListed, originalCwd, createdAt, eventCount, lastEventTime, contentHash, pinned, archived, agentPreset, attachments, logBytes, active }, paired) => ({ id, workspaceKey, workspaceListed, originalCwd, createdAt, eventCount, lastEventTime, contentHash, pinned, archived, agentPreset, attachments, ...(paired && { logBytes, active }) });
  const skillMeta = ({ root, relPath, key, mtimeMs, size, sha256 }) => ({ root, relPath, key, mtimeMs, size, sha256 });
  const hasModelContent = (item) => Boolean(
    (item?.preview?.syncedProviders?.length > 0)
    || item?.preview?.defaultModel
    || (item?.preview?.subagentAllowedCount > 0)
    || item?.preview?.codexPrefsIncluded
  );
  const modelMeta = (item) => ({ hash: item.hash, updatedAt: item.updatedAt, hasContent: item.hasContent ?? hasModelContent(item) });
  const modelBundle = (item) => ({ ...modelMeta(item), payload: item.payload });
  async function importSession(payload, sourceDeviceName, allowAttachmentPayload, allowDelta, sourceDeviceId, taggedPeer = false, check) {
    const result = await exclusiveTransferWrite(() => {
      check?.();
      return importSessionTransferPayload(payload,
        { ...sessionOptions(), sourceDeviceName, allowAttachmentPayload, allowDelta, signal: lifetime.signal,
          checkSession: id => {
            checkSession(id);
            // A differently cased path may resolve to the same log on APFS/NTFS.
            if (sessions.blockedIds().some(other => other.toLowerCase() === id.toLowerCase())) throw fail('Session unavailable', 404);
          }, protectedFlags: id => sessions.protectedFlags(id),
          onImported: sourceDeviceId && ((targetId, facts) => sessionDevices.received(targetId, facts, sourceDeviceId, taggedPeer ? payload.deviceTags : undefined)) });
    });
    if (sourceDeviceId && ['imported', 'updated', 'forked'].includes(result.status)) changes.changed('sessions', result.targetId, sourceDeviceId);
    return result;
  }
  const sessionEntry = async (id) => {
    const entry = (await scanLocalSessions({ ...sessionOptions(), onlyId: id })).sessions[0];
    if (!entry) throw fail('Session not found', 404);
    return entry;
  };
  const sessionAttachment = async (entry, key) => {
    const ref = (await readSessionAttachmentRefs(entry)).get(key);
    if (!ref) throw fail('Attachment is not referenced by this session', 404);
    return ref;
  };
  async function outgoingSession(entry, includeAttachments, knownAttachments = [], base, recipient) {
    if (!includeAttachments && (await readSessionAttachmentRefs(entry)).size) throw fail('会话含附件。请先更新两台电脑的跨设备同步插件，并通过 Tailscale 同步。', 412);
    const payload = await readSessionTransferPayload(entry, { includeAttachments, knownAttachments, base, signal: lifetime.signal, attachmentStore: service('attachments'),
      deviceTags: recipient && ((id, facts) => sessionDevices.wire(id, facts, recipient)) });
    if (sessions.protectedFlags(entry.id)) { delete payload.archived; delete payload.pinned; }
    return payload;
  }
  async function importSkill(payload, expected) {
    validateSkill(payload?.root, payload?.relPath);
    return exclusiveTransferWrite(async () => {
      const options = { ...skillOptions(), root: payload.root, relPath: payload.relPath };
      if (expected !== undefined) {
        const current = await readSkillFile(options).catch(err => { if (err.code !== 'ENOENT') throw err; });
        if ((current?.sha256 ?? null) !== expected) throw fail('技能已在本机变更，等待下一轮核对。', 409);
      }
      return writeSkillFile({ ...options, mtimeMs: payload.mtimeMs, contentBase64: payload.contentBase64 });
    });
  }
  async function importModels(bundle, expected, sourceDeviceId) {
    if (!object(bundle) || typeof bundle.hash !== 'string' || !object(bundle.payload)) throw fail('Invalid model bundle');
    return exclusive(async () => {
      if (expected !== undefined && (await collectLocalModelConfig(modelOptions())).hash !== expected) throw fail('模型设置已在本机变更，等待下一轮核对。', 409);
      let result;
      applyingModels = true;
      try { result = await applyRemoteModelConfig(bundle, modelOptions()); } finally { applyingModels = false; }
      const observed = await collectLocalModelConfig(modelOptions());
      transientMeta = { lastHash: observed.hash, updatedAt: numberTime(bundle.updatedAt) || Date.now() };
      await saveConfig({ ...config, modelConfigMeta: transientMeta });
      if (sourceDeviceId && result.status === 'applied') changes.changed('models', undefined, sourceDeviceId);
      return result;
    });
  }

  async function probePairing(req) {
    const body = await readJsonBody(req, 4 * 1024);
    const pairing = config.serverEnabled && currentCode();
    if (!pairing || typeof body.codeHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.codeHash)) {
      return { ok: true, matched: false };
    }
    if (!timingSafeEqual(Buffer.from(body.codeHash, 'utf8'), Buffer.from(pairing.hashHex, 'utf8'))) {
      return { ok: true, matched: false };
    }
    const { hostname, ...info } = device();
    return { ok: true, matched: true, ...info, port: config.listenPort };
  }

  async function handlePeer(req, res) {
    if (config.tailscaleOnly && !isTailscaleOrLoopbackIp(req.socket?.remoteAddress)) {
      throw fail('Tailscale encrypted network required', 403);
    }
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith(`${API}/`)) throw fail('Not found', 404);
    const route = url.pathname.slice(API.length + 1);
    const method = req.method;
    if (method === 'POST' && route === 'pair/probe') return probePairing(req);
    if (method === 'POST' && route === 'pair/claim') return claimPairing(req);
    if (route === 'pair/invite') return quick.inbound(req);
    if (route === 'bootstrap/claim') {
      if (method !== 'POST') throw fail('Method not allowed', 405);
      if (url.search) throw fail('Invalid bootstrap request');
      return claimBootstrap(req);
    }
    if (route === 'mail/exchange') return mailTransport.inbound(req);
    const authorization = digest(req.headers.authorization || '');
    let clientId;
    for (const [id, token] of Object.entries(secrets.clientTokens)) {
      if (tokenValid(token) && timingSafeEqual(authorization, digest(`Bearer ${token}`))) clientId = id;
    }
    const legacyMatch = secrets.serverToken && timingSafeEqual(authorization, digest(`Bearer ${secrets.serverToken}`));
    const client = clientId && config.authorizedClients.find(x => x.id === clientId);
    if (!client && !legacyMatch) throw fail('Unauthorized', 401);
    const scoped = client && client.bootstrap !== undefined;
    const scope = url.searchParams.get('scope');
    function assertScopedCurrent() {
      if (scoped && !bootstrapGrantCurrent(client, authorization)) throw fail('Bootstrap grant is no longer authorized', 403);
    }
    if (scoped) {
      if (method !== 'GET' || !(route === 'hello' || route === 'plugin-selection' || route === 'plugin-enrollment' || route === 'skill'
          || (route === 'manifest' && ['plugins', 'skills'].includes(scope) && url.searchParams.getAll('scope').length === 1))) {
        throw fail('Bootstrap grant is read-only and limited to plugins and skills', 403);
      }
      assertScopedCurrent();
      const identity = await authenticateBootstrap(req);
      if (identity.nodeId !== client.bootstrap.nodeId || identity.publisherNodeId !== client.bootstrap.publisherNodeId) throw fail('Bootstrap grant is bound to another Tailscale node', 403);
      assertScopedCurrent();
    }
    if (client) markClientActivity(clientId);
    const privatePair = Boolean(client && (scoped || isTailscaleOrLoopbackIp(req.socket?.remoteAddress)));
    if (method === 'GET' && route === 'hello') {
      const info = hello();
      if (client && !scoped) Object.assign(info.capabilities, { sessionDelta: true, sessionDevices: privatePair,
        ...management.hello(req, client, url.searchParams.get('management')),
        sessionChunks: privatePair && config.scopes.sessions && isTailscaleOrLoopbackIp(req.socket?.localAddress) ? 1 : 0,
        deviceDisplay: privatePair && config.scopes.sessions && isTailscaleOrLoopbackIp(req.socket?.localAddress),
        pluginNotice: privatePair && config.autoSyncEnabled && config.scopes.plugins && config.peers.some(p => p.enabled && p.id === config.pluginSync.sourcePeerId && p.deviceId === client.deviceId) });
      if (scoped) {
        const { hostname, ...scopedInfo } = info;
        return { ...scopedInfo, scopes: { sessions: false, models: false, skills: true, plugins: true },
          capabilities: { ...info.capabilities, sessionAttachments: false, signedUpdates: false } };
      }
      return info;
    }
    if (route === 'session-management') {
      if (method !== 'POST' || scoped || legacyMatch || !privatePair || url.search) throw fail('Management unavailable', 403);
      return management.inbound(req, client);
    }
    if (route === 'device-display') {
      const allowed = () => privatePair && !scoped && config.scopes.sessions && isTailscaleOrLoopbackIp(req.socket?.localAddress)
        && config.authorizedClients.some(c=>c.id===client.id && client.deviceId===c.deviceId && !c.bootstrap)
        && timingSafeEqual(authorization,digest(`Bearer ${secrets.clientTokens[client.id]}`));
      if (!allowed()) throw fail('Private session pairing required',403);
      if (method==='POST') {
        const {packet,signature} = await readJsonBody(req,2*1024*1024);
        if (!allowed() || !await sessionDevices.ingest(client.deviceId,packet,signature)) throw fail('Display directory not accepted',403);
      } else if (method!=='GET') throw fail('Method not allowed',405);
      const display = await sessionDevices.receipt(client.deviceId);
      if (!allowed()) throw fail('Session pairing changed',403);
      return {ok:true,deviceId:config.deviceId,display:display??null};
    }
    if (route === 'signed-release') {
      if (method !== 'GET') throw fail('Method not allowed', 405);
      if (!privatePair || config.packageUpdates.mode !== 'publish' || config.packageUpdates.transport !== 'peer' || !isTailscaleOrLoopbackIp(req.socket?.localAddress)) throw fail('Paired private-network publisher required', 403);
      const version = url.searchParams.get('version');
      if (!version || version.length > 128) throw fail('Invalid installed version');
      try { return { ok: true, ...updates.offer(version) }; } catch { throw fail('Invalid installed version'); }
    }
    if (route === 'plugin-notice') {
      // This contains no settings or bundle names. Only the already selected
      // source can ask a follower to re-read its own allowlisted selection.
      const source = config.peers.find(p => p.id === config.pluginSync.sourcePeerId && p.enabled && p.deviceId === client?.deviceId);
      if (method !== 'POST' || !privatePair || !source || !config.scopes.plugins) throw fail('Not the configured plugin source', 403);
      await readJsonBody(req, 128);
      changes.changed('plugins', undefined, undefined, source.id);
      return { ok: true };
    }
    if (route === 'plugin-selection') {
      if (method !== 'GET') throw fail('Method not allowed', 405);
      if (!privatePair || !config.scopes.plugins) throw fail('Trusted plugin selection sharing is not enabled', 403);
      // A follower cannot be another follower's authority. It keeps its own
      // mirror settings and never republishes an automatically received state.
      if (config.pluginSync.sourcePeerId) return { ok: true, selection: [] };
      const selection = await collectPluginSelection(service('pluginManager'), config.pluginSync.bundles);
      assertScopedCurrent();
      return { ok: true, selection };
    }
    if (route === 'plugin-enrollment') {
      if (method !== 'GET') throw fail('Method not allowed', 405);
      const policy = config.pluginSync;
      const updatesPolicy = config.packageUpdates;
      if (!privatePair || (!scoped && !isTailscaleOrLoopbackIp(req.socket?.localAddress)) || !config.scopes.plugins || policy.sourcePeerId
        || updatesPolicy.mode !== 'publish' || updatesPolicy.transport !== 'github') throw fail('Paired private-network publisher required', 403);
      const repository = url.searchParams.get('repository');
      const challenge = url.searchParams.get('challenge');
      if (repository !== updatesPolicy.repository || !/^[0-9a-f]{64}$/.test(challenge ?? '')) throw fail('Invalid enrollment request');
      const bundles = (await collectPluginSelection(service('pluginManager'), policy.bundles)).map(row => row.name);
      const canOffer = () => config.pluginSync === policy && config.packageUpdates === updatesPolicy && config.scopes.plugins
        && config.authorizedClients.some(row => row.id === client.id && row.deviceId === client.deviceId)
        && timingSafeEqual(authorization, digest(`Bearer ${secrets.clientTokens[client.id]}`));
      if (!canOffer()) throw fail('Publisher authorization changed before signing', 409);
      const offer = await updates.attestEnrollment({ repository, deviceId: config.deviceId, receiverDeviceId: client.deviceId, challenge, bundles });
      if (!offer || !canOffer()) throw fail('Publisher signing is not ready', 503);
      assertScopedCurrent();
      return { ok: true, offer };
    }
    if (method === 'GET' && route === 'manifest') {
      if (scope !== null && !kinds.includes(scope)) throw fail('Invalid sync scope');
      const ids = url.searchParams.getAll('id');
      if (ids.length && (!client || scoped || scope !== 'sessions' || ids.length > MAX_CHANGED_SESSIONS || !ids.every(idValid))) throw fail('Invalid session filter');
      const selected = scope === null ? config.scopes : { [scope]: config.scopes[scope] };
      const shareTags = privatePair && !scoped && selected.sessions && url.searchParams.get('devices') === '1';
      const local = scoped && scope === 'skills'
        ? { skills: (await scanLocalSkills({ ...skillOptions(), includeSymlinks: false })).files }
        : await localManifest(selected, url.searchParams.get('dryRun') !== 'true', privatePair && !scoped && url.searchParams.get('attachments') === 'true', ids.length ? new Set(ids) : undefined, shareTags);
      assertScopedCurrent();
      const { hostname, ...info } = device();
      return { ok: true, device: scoped ? info : { ...info, hostname },
        ...(local.sessions && { blockedSessionIds: [...new Set([...sessions.blockedIds(), ...managing])],
          sessions: local.sessions.filter(entry => !blockedSession(entry.id) && entry.epoch === epoch(entry.id)).map(entry => ({ ...sessionMeta(entry, Boolean(client)),
          ...(entry.protectedFlags && { protectedFlags: true }),
          ...(shareTags && { deviceTags: sessionDevices.wire(entry.id, entry.facts,client.deviceId) }) })) }),
        ...(local.skills && { skills: local.skills.map(skillMeta) }),
        ...(local.models && { models: modelMeta(local.models) }) };
    }
    const sessionMatch = /^session\/([^/]+)$/.exec(route);
    const attachmentMatch = /^session-attachment\/([^/]+)\/([a-f0-9]{64})$/.exec(route);
    const kind = sessionMatch || attachmentMatch ? 'sessions' : route === 'skill' ? 'skills' : route === 'models' ? 'models' : null;
    if (!kind) throw fail('Not found', 404);
    if (!config.scopes[kind]) throw fail('Sync scope disabled', 403);
    if (!['POST', 'GET'].includes(method)) throw fail('Method not allowed', 405);
    if (kind === 'sessions') {
      const [, id, key] = sessionMatch ?? attachmentMatch;
      if (!idValid(id)) throw fail('Invalid session ID');
      const mode = url.searchParams.get('chunks');
      if ((attachmentMatch || mode !== null) && !privatePair) throw fail('Paired private-network device required', 403);
      const version = epoch(id), generation = chunkGeneration;
      const check = () => {
        lifetime.signal.throwIfAborted();
        checkSession(id, version);
        if (mode === null) return;
        const current = config.authorizedClients.find(c => c.id === clientId && c.deviceId === client.deviceId);
        if (generation !== chunkGeneration || !current || current.bootstrap !== undefined || !isTailscaleOrLoopbackIp(req.socket?.localAddress)
            || !config.serverEnabled || !config.scopes.sessions || !tokenValid(secrets.clientTokens[clientId])
            || !timingSafeEqual(authorization, digest(`Bearer ${secrets.clientTokens[clientId]}`))) throw fail('Session transfer no longer authorized', 403);
      };
      check();
      const slot = mode === null ? null : `in:${clientId}:${client.deviceId}:${authorization.toString('hex')}:${version}:${route}`;
      if (method === 'GET') {
        if (mode === 'read') return chunks.download(slot, url.searchParams.get('sha256'), url.searchParams.get('offset'));
        if (mode !== null && mode !== 'open') throw fail('Invalid transfer mode');
        const body = { ok: true };
        if (attachmentMatch) {
          const file = await sessionAttachment(await sessionEntry(id), key);
          body.attachment = await encodeAttachment(file, service('attachments'), lifetime.signal);
        } else {
          const includeAttachments = privatePair && url.searchParams.get('attachments') === 'true';
          const known = includeAttachments ? (req.headers['x-dsh-known-attachments'] ?? '').split(',').slice(0, 96).filter(attachmentKeyValid) : [];
          const base = client && url.searchParams.has('base') ? { contentHash: url.searchParams.get('base'), eventCount: Number(url.searchParams.get('count')) } : undefined;
          if (base && !validSessionBase(base)) throw fail('Invalid session base');
          body.session = await outgoingSession(await sessionEntry(id), includeAttachments, known, base, privatePair && url.searchParams.get('devices') === '1' && client.deviceId);
        }
        check();
        return mode === 'open' ? chunks.offer(slot, body) : body;
      }
      const commit = async body => {
        if (attachmentMatch) {
          const file = await sessionAttachment(await sessionEntry(id), key);
          return { ok: true, result: await exclusiveTransferWrite(() => {
            check();
            return importAttachment(file, body.attachment, service('attachments'), lifetime.signal);
          }) };
        }
        const session = body.session ?? body;
        if (session?.id !== id) throw fail('Session ID mismatch');
        return { ok: true, result: await importSession(session, typeof body.sourceDeviceName === 'string' ? body.sourceDeviceName.slice(0, 255) : 'peer', privatePair, Boolean(client), client?.deviceId, privatePair, check) };
      };
      if (mode === null) return commit(await readJsonBody(req));
      const part = await readJsonBody(req, mode === 'probe' ? 1024 : CHUNK_LIMIT);
      check();
      return chunks.upload(slot, mode, part, commit);
    }
    if (route === 'skill') {
      if (method === 'GET') {
        const root = url.searchParams.get('root');
        const relPath = url.searchParams.get('path');
        validateSkill(root, relPath);
        const skill = await readSkillFile({ ...skillOptions(), ...(scoped && { includeSymlinks: false }), root, relPath });
        assertScopedCurrent();
        return { ok: true, skill };
      }
      const body = await readJsonBody(req);
      return { ok: true, result: await importSkill(body.skill ?? body) };
    }
    if (method === 'GET') return { ok: true, models: modelBundle(await localModels(true)) };
    const body = await readJsonBody(req);
    return { ok: true, result: await importModels(body.models ?? body, undefined, client?.deviceId) };
  }

  function stopDiscovery() {
    const socket = discoverySocket;
    discoverySocket = undefined;
    try { socket?.close(); } catch { /* already closed */ }
  }
  async function startDiscovery() {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    discoverySocket = socket;
    socket.on('message', (buffer, rinfo) => {
      if (config.tailscaleOnly && !isTailscaleOrLoopbackIp(rinfo.address)) return;
      const pairing = config.serverEnabled && server?.listening && currentCode();
      if (!pairing || discoverySocket !== socket) return;
      const msg = udpMessage(buffer);
      if (msg?.t !== 'dsh-sync-find' || msg.v !== 1 || typeof msg.nonce !== 'string' || !msg.nonce.length || msg.nonce.length > 128
          || typeof msg.codeHash !== 'string' || !/^[a-f0-9]{64}$/.test(msg.codeHash)
          || !timingSafeEqual(Buffer.from(pairing.hashHex), Buffer.from(msg.codeHash))) return;
      const reply = { t: 'dsh-sync-found', v: 1, nonce: msg.nonce, deviceId: config.deviceId, deviceName: config.deviceName,
        platform: process.platform, osLabel: deviceOsLabel(), port: config.listenPort, urls: addressesForState().map(a => a.url) };
      let data = Buffer.from(JSON.stringify(reply));
      while (data.length > UDP_LIMIT && reply.urls.length) {
        reply.urls.pop();
        data = Buffer.from(JSON.stringify(reply));
      }
      if (data.length > UDP_LIMIT) { reply.deviceName = reply.deviceName.slice(0, 64); data = Buffer.from(JSON.stringify(reply)); }
      if (data.length <= UDP_LIMIT) socket.send(data, rinfo.port, rinfo.address, () => {});
    });
    await new Promise(resolve => {
      socket.once('close', resolve);
      socket.on('error', err => {
        if (discoverySocket === socket) { discoveryWarning = errText(err); stopDiscovery(); }
        resolve();
      });
      socket.bind(config.discoveryPort, '0.0.0.0', () => { socket.unref(); resolve(); });
    });
  }
  async function discoverPeerByCode(normalizedCode, timeoutMs = 8000) {
    const ts = await tailscale.getStatus();
    const encrypted = config.tailscaleOnly || ts.connected;
    const ips = [...new Set(ts.onlinePeerIps)];
    if (encrypted && !ips.length) {
      throw fail('无法自动找到 Tailscale 设备。请在另一台电脑点「复制配对码」，再粘贴整串。', 404);
    }
    const codeHash = digest(normalizedCode).toString('hex');
    const nonce = randomBytes(16).toString('hex');
    const query = Buffer.from(JSON.stringify({ t: 'dsh-sync-find', v: 1, nonce, codeHash }));
    const port = config.discoveryPort;
    const probeController = new AbortController();
    return new Promise((resolve, reject) => {
      // Do not leak the discovery hash onto a public Wi-Fi while on the tailnet.
      const socket = encrypted ? null : createSocket('udp4');
      let done = false, retry;
      const abort = () => finish(lifetime.signal.reason);
      const notFound = () => fail('找不到配对设备。请保持对方的 DSH 打开，确认两台电脑都已连接 Tailscale，再粘贴完整配对码重试。', 404);
      const timeout = setTimeout(() => finish(notFound()), timeoutMs);
      function finish(error, result) {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        clearTimeout(retry);
        probeController.abort();
        lifetime.signal.removeEventListener('abort', abort);
        try { socket?.close(); } catch { /* already closed */ }
        if (error) reject(error); else resolve(result);
      }
      socket?.on('error', finish);
      socket?.on('message', (buffer, rinfo) => {
        const reply = udpMessage(buffer);
        if (reply?.t !== 'dsh-sync-found' || reply.v !== 1 || reply.nonce !== nonce || !idValid(reply.deviceId)
            || reply.deviceId === config.deviceId || !Number.isInteger(reply.port) || reply.port < 1 || reply.port > 65535) return;
        finish(null, { ...reply, url: `http://${rinfo.address}:${reply.port}` });
      });
      if (lifetime.signal.aborted) return abort();
      lifetime.signal.addEventListener('abort', abort, { once: true });
      socket?.bind(0, '0.0.0.0', () => {
        try { socket.setBroadcast(true); } catch (err) { return finish(err); }
        const targets = broadcastTargets();
        const send = () => { if (!done) for (const address of targets) socket.send(query, port, address, () => {}); };
        send();
        retry = setTimeout(send, 600);
      });
      if (encrypted) void (async () => {
        const probeSignal = AbortSignal.any([lifetime.signal, probeController.signal, AbortSignal.timeout(Math.max(800, timeoutMs - 200))]);
        await Promise.allSettled(ips.slice(0, 32).map(async ip => {
          await Promise.allSettled([...new Set([PEER_PORT, config.listenPort])].map(async port => {
            const url = `http://${ip}:${port}`;
            const res = await fetch(`${url}${API}/pair/probe`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ codeHash }), signal: probeSignal, redirect: 'error',
            });
            if (!res.ok) { await res.body?.cancel().catch(() => {}); return; }
            const data = await readJsonBody(res.body || [], 4 * 1024);
            if (data?.ok === true && data.matched === true && idValid(data.id) && data.id !== config.deviceId) {
              finish(null, { deviceId: data.id, deviceName: data.name, platform: data.platform, osLabel: data.osLabel, port, url });
            }
          }));
        }));
        finish(notFound());
      })().catch(finish);
    });
  }
  function stopKeepAwake() {
    const child = caffeinateChild;
    caffeinateChild = undefined;
    child?.kill();
  }
  function updateKeepAwake() {
    if (process.platform !== 'darwin' || !config.serverEnabled || !config.keepAwake || lifetime.signal.aborted) return stopKeepAwake();
    if (caffeinateChild) return;
    const child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeinateChild = child;
    const forget = () => { if (caffeinateChild === child) caffeinateChild = undefined; };
    child.once('error', forget);
    child.once('exit', forget);
    child.unref();
  }

  function closeServer() {
    stopDiscovery();
    const current = server;
    server = undefined;
    if (!current) return Promise.resolve();
    return new Promise(resolve => { current.close(() => resolve()); current.closeAllConnections?.(); });
  }
  async function restartServer() {
    await closeServer();
    serverError = null;
    discoveryWarning = null;
    if (!config.serverEnabled || lifetime.signal.aborted) return;
    const current = createServer(async (req, res) => {
      try {
        const body = await handlePeer(req, res);
        sendJson(res, 200, body);
      } catch (err) {
        req.resume();
        sendJson(res, err.statusCode || 500, { ok: false, error: err.statusCode ? errText(err) : 'Peer operation failed' });
      }
    });
    server = current;
    await new Promise(resolve => {
      current.on('error', err => { if (server === current) serverError = errText(err); resolve(); });
      current.once('close', resolve);
      current.listen(config.listenPort, config.listenHost, resolve);
    });
    if (server === current && current.listening && !lifetime.signal.aborted) await startDiscovery();
  }
  function watchRecovery() {
    if (recoveryTimer || !waitingForTunnel.size || lifetime.signal.aborted || !config.autoSyncEnabled) return;
    // Only check the local adapter while an automatic round is waiting. A
    // regular round remains the fallback on systems without a visible adapter.
    recoveryTimer = setInterval(() => {
      if (updates.isApplying() || !tunnelPresent()) return;
      changes.reconcile(waitingForTunnel);
    }, 15_000);
    recoveryTimer.unref?.();
  }
  function clearRecovery() {
    clearInterval(recoveryTimer);
    recoveryTimer = undefined;
    waitingForTunnel.clear();
  }
  function restartTimer() {
    clearInterval(timer);
    clearRecovery();
    changes.stop();
    if (!lifetime.signal.aborted && config.autoSyncEnabled && config.peers.some(x => x.enabled)) {
      changes.start();
      timer = setInterval(() => changes.reconcile(), config.autoSyncIntervalMinutes * 60_000);
      timer.unref?.();
    }
  }
  function scheduleUpdates(immediate = false) {
    clearTimeout(updateTimer);
    if (lifetime.signal.aborted || config.packageUpdates.mode === 'off') return;
    // Preserve the coordinator lane across replacement of this plugin. New
    // instances start inside DSH's HMR transaction and must not inherit it.
    if (!updateLanes.has(dir)) updateLanes.set(dir, AsyncLocalStorage.snapshot());
    const interval = config.packageUpdates.transport === 'github-public'
      ? 3_600_000 + Math.floor(Math.random()*300_000) : UPDATE_INTERVAL_MS;
    updateTimer = updateLanes.get(dir)(() => setTimeout(async () => {
      await updates.check();
      scheduleUpdates();
    }, immediate ? 250 : updateTestOptions?.intervalMs ?? interval));
    updateTimer.unref?.();
  }
  function start() {
    return ready ??= (async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const stored = await readJsonFile(configFile, null);
      if (stored) config = { ...configChanges(config, stored), deviceId: stored.deviceId || config.deviceId,
        peers: Array.isArray(stored.peers) ? stored.peers.filter(p => idValid(p?.id)).map(({ id, deviceId, name, url, enabled, lastStatus, lastSeenPlatform, lastSeenOsLabel, lastSyncAt, lastError, lastSeenPluginVersion, lastSeenUpdateMode, receiverBootstrap, mailEpoch, mailPair, mailOutgoingOnly, managementUnpaired }) => ({ id, deviceId, name, url, enabled, lastStatus, lastSeenPlatform, lastSeenOsLabel, lastSyncAt, lastError, lastSeenPluginVersion, lastSeenUpdateMode, ...(receiverBootstrap !== undefined && {receiverBootstrap}), ...(idValid(mailEpoch) && {mailEpoch}), ...(idValid(mailPair) && {mailPair}), ...(mailOutgoingOnly===true && {mailOutgoingOnly:true}), ...(managementUnpaired === true && {managementUnpaired:true}) })) : [],
        authorizedClients: Array.isArray(stored.authorizedClients) ? stored.authorizedClients.filter(x => idValid(x?.id) && idValid(x.deviceId)).map(x=>({...clientMeta(x),...(idValid(x.mailPair) && {mailPair:x.mailPair}), ...(object(x.management) && {management:x.management})})) : [],
        modelConfigMeta: stored.modelConfigMeta ?? config.modelConfigMeta };
      else if (updateTestOptions?.bootstrapReceiverFresh === true) {
        config = { ...config, serverEnabled:false, tailscaleOnly:true, scopes:{ sessions:false, skills:true, models:false, plugins:false } };
        bootstrapFresh = true;
      } else config = { ...config, tailscaleOnly:true }; // New installs default to the private network, never change an existing LAN preference.
      await sessions.init();
      await sessionDevices.init();
      history = (await readJsonFile(historyFile, [])).slice(0, 40);
      // Older versions recorded failed attempts as lastSyncAt. Only claim a
      // successful timestamp when a completed sync, not a probe, supports it.
      for (const peer of config.peers) {
        const rows = history.filter(row => row.peerId === peer.id && !row.dryRun && !row.changedOnly);
        const latest = rows[0];
        if (!latest) continue;
        peer.lastStatus = latest.ok ? 'ok' : 'error';
        peer.lastError = latest.error;
        if (!latest.ok && peer.lastSyncAt === latest.finishedAt) peer.lastSyncAt = rows.find(row => row.ok)?.finishedAt ?? null;
      }
      const disk = await readJsonFile(secretsFile, null);
      if (disk) secrets = disk;
      lifetime.signal.throwIfAborted();
      await changeSecrets(current => {
        const preferred = disk ?? current;
        return { serverToken: tokenValid(preferred.serverToken) ? preferred.serverToken : freshToken(), peerTokens: object(preferred.peerTokens) ? preferred.peerTokens : {},
          clientTokens: object(preferred.clientTokens) ? preferred.clientTokens : {} };
      });
      if (!stored || config.authorizedClients.some(c => c.management && !management.access(c).canManage)) await saveConfig(config);
      await restartServer();
      updateKeepAwake();
      restartTimer();
      if (!lifetime.signal.aborted && (!config.serverEnabled || server?.listening)) {
        const root = await realpath(updateRoot);
        const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
        if (!lifetime.signal.aborted) {
          runningVersion = version;
          forgetLive = announceLiveRevision(root, version);
        }
      }
      scheduleUpdates(true);
      mailTransport.start();
    })();
  }
  function dispose() { lifetime.abort(); changes.stop(); forgetLive?.(); clearPairingCode(); clearRecovery(); clearInterval(timer); clearTimeout(updateTimer); clearTimeout(activityTimer); stopKeepAwake(); tailscale.dispose(); void closeServer(); }
  const publicPeer = ({mailEpoch,mailPair,mailOutgoingOnly,managementUnpaired,...p}) => ({ ...p, lastSeenOsLabel: p.lastSeenOsLabel ?? null, hasToken: Object.hasOwn(secrets.peerTokens, p.id) });
  function addressesForState() {
    const addresses = getLocalNetworkAddresses(config.listenPort);
    if (['0.0.0.0', '::'].includes(config.listenHost)) return addresses;
    return addresses.filter(x => x.address === config.listenHost);
  }
  async function getState({ trackModels = true, ensurePairingCode = false } = {}) {
    await start();
    const credentialState = config.packageUpdates;
    const [ss, sk, models, tsStatus, pluginChoices, githubStatus] = await Promise.all([scanLocalSessions({ ...sessionOptions(), summaryCache }), skillScan(), localModels(trackModels), tunnelStatus(),
      config.scopes.plugins ? availablePluginSelections(service('pluginManager')).catch(() => []) : [],
      credentialState.transport === 'github' && credentialState.mode !== 'off' ?
        service('credentials')?.describeRecord?.(githubUpdateCredentialKey(credentialState.repository, credentialState.mode)) : null]);
    if (ensurePairingCode && !currentCode()) makeCode();
    const { deviceId, peers, authorizedClients, modelConfigMeta, ...publicConfig } = config;
    const blocked = tunnelBlock(tsStatus);
    const addresses = addressesForState().filter(a => !blocked || a.kind !== 'tailscale');
    const token = secrets.serverToken;
    const pairing = currentCode();
    return { ok: true, device: device(), invitations: invitations(),
      server: { enabled: config.serverEnabled, running: !!server?.listening, host: config.listenHost, port: config.listenPort, error: serverError, addresses, discoveryWarning },
      tailscale: tsStatus, packageUpdates: { ...updates.state(), githubCredentialConfigured: githubStatus?.configured === true },
      capabilities: { keepAwakeSupported: process.platform === 'darwin' },
      authorizedClients: authorizedClients.map(row => ({ ...clientMeta({ ...row, lastConnectedAt: Math.max(row.lastConnectedAt, clientActivity.get(row.id) ?? 0) }), ...management.access(row) })),
      pairing: { activeCode: pairing ? { code: pairing.code, expiresAt: pairing.expiresAt } : null,
        directCodes: pairing ? addresses.map(({ kind, url, address, interface: iface }) => ({ kind, interface: iface, address, url, code: `${pairing.code}@${address}:${config.listenPort}` })) : [],
        hasToken: Boolean(token), tokenPreview: token ? `dshs_…${token.length >= 8 ? token.slice(-4) : '••••'}` : null,
        pairingCodes: token ? addresses.map(({ kind, url, interface: iface }) => ({ kind, url, label: `${kind === 'tailscale' ? 'Tailscale' : 'LAN'} · ${iface}`, code: encodePairingCode({ name: config.deviceName, url, token }) })) : [] },
      config: structuredClone(publicConfig), localWorkspaces: ss.workspaces, pluginChoices,
      summary: { sessionCount: ss.sessions.length, legacySessionCount: ss.sessions.filter(row => row.legacyFrame).length,
        skillFileCount: sk.files.length, skippedSymlinks: sk.skippedSymlinks, modelPreview: models.preview },
      peers: peers.map(peer => {
        const latest = history.find(row => row.peerId === peer.id && !row.dryRun && !row.changedOnly);
        const connection = needsTunnel(peer) && tsStatus?.onlinePeers?.find(row => row.ip === new URL(peer.url).hostname)?.connection;
        return { ...publicPeer(peer), lastAttemptAt: latest?.finishedAt ?? peer.lastSyncAt ?? null, pending: latest?.pending ?? 0,
          ...(connection && { connection }),
          ...(lanes.has(peer.id) && { syncing: { ...lanes.get(peer.id) } }),
          ...(blocked && needsTunnel(peer) && { connectionIssue: tsStatus.state, connectionHint: blocked }) };
      }), syncing: { ...syncing }, history: structuredClone(history) };
  }
  async function updateConfig(patch) {
    await start();
    if ('packageUpdates' in patch && !updates.isApplying()) updateLanes.set(dir, AsyncLocalStorage.snapshot());
    await exclusive(async () => {
      if (syncing.active || updates.isApplying()) throw fail('Sync or plugin update already in progress', 409);
      const previous = config;
      const value = configChanges(config, patch);
      if ('customToken' in patch && !tokenValid(patch.customToken)) throw fail('Invalid token');
      if ('customToken' in patch || patch.rotateToken === true) {
        await changeSecrets(current => ({ ...current, serverToken: patch.customToken ?? freshToken() }));
      }
      const removed = value.bootstrap !== config.bootstrap
        ? config.authorizedClients.filter(row => row.bootstrap !== undefined && (!value.bootstrap.allowedNodeIds.includes(row.bootstrap?.nodeId)
          || value.packageUpdates.repository !== row.bootstrap?.repository)) : [];
      if (removed.length) {
        const ids = new Set(removed.map(row => row.id));
        await saveConfig({ ...value, authorizedClients: value.authorizedClients.filter(row => !ids.has(row.id)) });
        for (const id of ids) clientActivity.delete(id);
        await changeSecrets(current => ({ ...current, clientTokens: Object.fromEntries(Object.entries(current.clientTokens).filter(([id]) => !ids.has(id))) }));
      } else await saveConfig(value);
      if (!config.serverEnabled) clearPairingCode();
      updateKeepAwake();
      if (['serverEnabled', 'listenHost', 'listenPort', 'discoveryPort'].some(k => previous[k] !== config[k]) || serverError || discoveryWarning) await restartServer();
      restartTimer();
      if ('pluginSync' in patch && !config.pluginSync.sourcePeerId) changes.changed('plugins');
      if ('packageUpdates' in patch) scheduleUpdates(true);
    });
  }
  async function changeGithubUpdateToken({ action, token } = {}) {
    await start();
    await exclusive(async () => {
      const { mode, transport, repository } = config.packageUpdates;
      if (transport !== 'github' || mode === 'off') throw fail('Save the private GitHub repository settings first');
      const credentials = service('credentials');
      if (!credentials?.modifyRecord || !credentials?.deleteRecord) throw fail('Protected DSH credential storage is not available', 503);
      const key = githubUpdateCredentialKey(repository, mode);
      if (action === 'clear') await credentials.deleteRecord(key);
      else if (action === 'set' && isGithubUpdateToken(token)) await credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: token }));
      else throw fail('Enter a fine-grained GitHub access token for this repository');
      scheduleUpdates(true);
    });
  }
  async function setMapping(row) {
    await start();
    await exclusive(async () => {
      if (syncing.active) throw fail('Sync already in progress', 409);
      await saveConfig(configChanges(config, { workspaceMappings: [...config.workspaceMappings.filter(x => x.key !== row.key), row] }));
    });
  }
  const getPeer = (id) => {
    const peer = config.peers.find(x => x.id === id);
    if (!peer) throw fail('Peer not found', 404);
    return peer;
  };
  async function addOrUpdatePeer(input) {
    await start();
    return exclusive(async () => {
      if (syncing.active) throw fail('Sync already in progress', 409);
      if (!object(input)) throw fail('Invalid peer');
      const url = input.url !== undefined ? peerUrl(input.url) : undefined;
      const previous = input.id ? getPeer(input.id) : config.peers.find(p => p.url === url);
      if (!url && !previous) throw fail('Peer URL required');
      if (url && config.peers.some(p => p.url === url && p.id !== previous?.id)) throw fail('Peer URL already exists');
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw fail('Invalid peer enabled flag');
      const id = previous?.id ?? randomUUID();
      if (previous?.receiverBootstrap !== undefined && ((url && url !== previous.url) || input.token !== undefined)) throw fail('Cannot retarget a scoped bootstrap pairing',403);
      if (input.token !== undefined ? !tokenValid(input.token) : !tokenValid(secrets.peerTokens[id])) throw fail('Valid peer token required');
      if (input.token !== undefined) await changeSecrets(current => ({ ...current, peerTokens: { ...current.peerTokens, [id]: input.token } }));
      const targetUrl = url ?? previous.url;
      const mailEpoch = previous && (input.token !== undefined || targetUrl !== previous.url || (input.enabled !== undefined && input.enabled !== previous.enabled)) ? randomUUID() : previous?.mailEpoch;
      const peer = { id, deviceId: previous?.deviceId, ...(mailEpoch && {mailEpoch}), ...(previous?.mailPair && {mailPair:previous.mailPair,...(previous.mailOutgoingOnly && {mailOutgoingOnly:true})}), ...(previous?.receiverBootstrap !== undefined && {receiverBootstrap:previous.receiverBootstrap}), url: targetUrl, name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 255) : previous?.name ?? new URL(targetUrl).hostname,
        ...((previous?.managementUnpaired || input.token !== undefined || targetUrl !== previous?.url) && { managementUnpaired: true }),
        enabled: input.enabled ?? previous?.enabled ?? true, lastStatus: previous?.lastStatus ?? 'never', lastSeenPlatform: previous?.lastSeenPlatform ?? null,
        lastSeenOsLabel: previous?.lastSeenOsLabel ?? null, lastSyncAt: previous?.lastSyncAt ?? null, lastError: previous?.lastError ?? null };
      await saveConfig({ ...config, peers: previous ? config.peers.map(p => p.id === id ? peer : p) : [...config.peers, peer] });
      restartTimer();
      return publicPeer(peer);
    });
  }
  function importPairingCode(code) { return addOrUpdatePeer(decodePairingCode(code)); }
  async function pairWithCode(rawInput, { hostOverride, picked = false } = {}) {
    const parsed = normalizePairingInput(rawInput);
    if (picked && (parsed.kind !== 'lan-code' || !hostOverride)) throw fail('请选择设备并输入 8 位配对码。');
    if (parsed.kind === 'legacy') return { ok: true, peer: await importPairingCode(rawInput), remoteDevice: null };
    await start();
    const target = parsed.targetUrl ?? (hostOverride ? pairingTarget(hostOverride) : (await discoverPeerByCode(parsed.normalized)).url);
    if (picked) {
      if (!tailscaleIP(new URL(target).hostname)) throw fail('请选择私网设备。', 403);
      assertUnpaired({ url: target });
    }
    const returnToken = freshToken();
    const addresses = addressesForState();
    const myUrl = picked ? addresses.find(a => a.kind === 'tailscale')?.url : config.serverEnabled ? addresses[0]?.url
      ?? (config.listenHost === '127.0.0.1' ? `http://127.0.0.1:${config.listenPort}` : undefined) : undefined;
    if (picked && (!myUrl || !config.serverEnabled || !server?.listening)) throw fail('请开启本机私网同步服务。', 503);
    const res = await fetch(`${target}${API}/pair/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
      body: JSON.stringify({ code: parsed.normalized, client: { deviceId: config.deviceId, deviceName: config.deviceName,
        platform: hostPlatform, osLabel: deviceOsLabel(), url: myUrl, returnToken } }),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw fail(`Pairing rejected (HTTP ${res.status})`, res.status === 401 ? 401 : 502);
    }
    const value = await readJsonBody(res.body || [], 16 * 1024);
    const remoteDevice = value.device;
    if (value.ok !== true || !tokenValid(value.token) || !idValid(remoteDevice?.id) || remoteDevice.id === config.deviceId) throw fail('Invalid pairing response', 502);
    const info = { deviceId: remoteDevice.id, name: boundedText(remoteDevice.name, 255) ?? remoteDevice.id,
      platform: boundedText(remoteDevice.platform, 32), osLabel: boundedText(remoteDevice.osLabel, 128), url: target };
    const { peer } = await exclusive(() => {
      if (picked) assertUnpaired(info);
      return storePairing(info, returnToken, value.token, !myUrl);
    });
    // Pairing is complete before starting the first transfer. Only the device
    // that entered the code starts it, and only when auto-sync is enabled.
    if (config.autoSyncEnabled && config.scopes.sessions && peer.enabled && !syncing.active) {
      void syncPeer(peer.id, { scope: 'sessions' }).catch(() => {});
    }
    return { ok: true, peer: publicPeer(peer), remoteDevice: { id: info.deviceId, name: info.name, platform: info.platform, osLabel: info.osLabel, port: remoteDevice.port } };
  }
  async function revokeClient(clientId) {
    if (!idValid(clientId)) throw fail('Invalid client ID');
    await start();
    return exclusive(async () => {
      const client = config.authorizedClients.find(row => row.id === clientId);
      if (client?.bootstrap !== undefined) {
        await saveConfig({ ...config, bootstrap: { allowedNodeIds: config.bootstrap.allowedNodeIds.filter(id => id !== client.bootstrap?.nodeId) },
          authorizedClients: config.authorizedClients.filter(row => row.id !== clientId) });
      }
      await changeSecrets(current => {
        const clientTokens = { ...current.clientTokens };
        delete clientTokens[clientId];
        return { ...current, clientTokens };
      });
      if (client?.bootstrap === undefined) await saveConfig({ ...config, authorizedClients: config.authorizedClients.filter(x => x.id !== clientId) });
      clientActivity.delete(clientId);
      return { ok: true, clientId, revoked: true };
    });
  }
  async function removePeer(id) {
    await start();
    return exclusive(async () => {
      if (syncing.active) throw fail('Sync already in progress', 409);
      getPeer(id);
      await saveConfig({ ...config, peers: config.peers.filter(x => x.id !== id) });
      delayedSessions.delete(id);
      backoff.forget(id);
      await changeSecrets(current => {
        const peerTokens = { ...current.peerTokens };
        delete peerTokens[id];
        return { ...current, peerTokens };
      });
      restartTimer();
      return { id, removed: true };
    });
  }
  async function remote(peer, route, body, large = false, readLimit = LIMIT, known = []) {
    if (peer.receiverBootstrap !== undefined) {
      const allowed = body === undefined && (/^(?:hello|plugin-selection)$/.test(route)
        || /^manifest\?(?:(?:dryRun=true)&)?scope=(?:skills|plugins)$/.test(route) || /^skill\?root=/.test(route));
      if (!allowed || !await checkBootstrapPublisher(peer.url, peer.receiverBootstrap)) throw fail('Scoped Tailscale publisher is unavailable or the request is not allowed', 403);
    }
    const token = secrets.peerTokens[peer.id];
    if (!tokenValid(token)) throw fail('Peer has no token');
    const data = body === undefined ? undefined : JSON.stringify(body);
    const bytes = data === undefined ? 0 : Buffer.byteLength(data);
    let wireBytes = bytes;
    if (bytes > LIMIT) throw fail('Transfer exceeds 64 MiB limit', 413);
    const resource = route.split(/[/?]/, 1)[0];
    const session = resource === 'session' || resource === 'session-attachment';
    const timeout = session ? sessionTransferTimeout(bytes) : large || resource === 'manifest' ? 60_000 : 20_000;
    const deadline = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, deadline.signal]);
    const started = performance.now();
    const expire = () => deadline.abort(new DOMException('Transfer timed out', 'TimeoutError'));
    let timer = setTimeout(expire, timeout).unref();
    const headers = { authorization: `Bearer ${token}`, ...(data !== undefined && { 'content-type': 'application/json' }) };
    if (known.length) headers['x-dsh-known-attachments'] = known.slice(0, 96).join(',');
    try {
      const res = await fetch(`${peerUrl(peer.url)}${API}/${route}`, { method: data === undefined ? 'GET' : 'POST',
        headers, body: data, signal, redirect: 'error' });
      if (session && data === undefined && res.ok) {
        // For a pull, only the response tells us the actual transfer size.
        // Count time already spent on the request; never restart a full budget.
        wireBytes = Number(res.headers.get('content-length'));
        const budget = sessionTransferTimeout(wireBytes);
        if (budget > timeout) {
          clearTimeout(timer);
          timer = setTimeout(expire, Math.max(1, budget - (performance.now() - started))).unref();
        }
      }
      return await readPeerResponse(res, readLimit);
    } catch (err) {
      lifetime.signal.throwIfAborted();
      const timedOut = signal.aborted || err.name === 'TimeoutError' || err.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
      if (!timedOut && !networkFailure(err) && err.cause?.code !== 'UND_ERR_SOCKET') throw err;
      const stage = ({ hello: '连接设备', manifest: '读取同步清单', session: '传输会话', 'session-attachment': '传输附件', skill: '传输技能', models: '传输模型配置' })[resource] ?? '连接对端';
      const hint = needsTunnel(peer) ? '请检查两台电脑的 Tailscale 连接和对端同步服务。' : '请检查网络和对端同步服务。';
      throw Object.assign(fail(`${stage}${timedOut ? '超时' : '失败'}。${hint}`, 502), { networkFailure: true, wireBytes });
    } finally {
      clearTimeout(timer);
    }
  }
  async function readPeerResponse(res, readLimit) {
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(fail(`Peer returned HTTP ${res.status}`, 502), { peerStatus: res.status });
    }
    if (Number(res.headers.get('content-length')) > readLimit) {
      await res.body?.cancel().catch(() => {});
      throw fail('Peer response exceeds size limit', 413);
    }
    const value = await readJsonBody(res.body || [], readLimit);
    if (value.ok !== true) throw fail('Invalid peer response', 502);
    return value;
  }
  async function probe(peer) {
    const info = await remote(peer, 'hello');
    if (info.protocol !== 1 || !idValid(info.deviceId) || !object(info.scopes)) throw fail('Incompatible peer protocol', 502);
    if (info.deviceId === config.deviceId) throw fail('Cannot sync with this device itself');
    if (peer.deviceId && peer.deviceId !== info.deviceId) throw fail('已配对的设备身份已变更，为保护同步内容，已停止传输。', 409);
    return { platform: boundedText(info.platform, 32), osLabel: boundedText(info.osLabel, 128),
      deviceId: info.deviceId, deviceName: typeof info.deviceName === 'string' ? info.deviceName.slice(0, 255) : peer.name, scopes: info.scopes,
      pluginVersion: validVersion(info.pluginVersion), updateMode: ['off','publish','follow'].includes(info.updateMode) ? info.updateMode : null,
      sessionDelta: info.capabilities?.sessionDelta === true && peer.deviceId === info.deviceId,
      sessionChunks: info.capabilities?.sessionChunks === 1 && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url) && peer.receiverBootstrap === undefined,
      sessionDevices: info.capabilities?.sessionDevices === true && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url),
      deviceDisplay: info.capabilities?.deviceDisplay === true && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url) && peer.receiverBootstrap===undefined,
      pluginNotice: info.capabilities?.pluginNotice === true && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url),
      attachmentSync: info.capabilities?.sessionAttachments === true && Boolean(service('attachments')) && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url),
      pluginSync: info.capabilities?.pluginSelection === true && Boolean(service('pluginManager')) && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url),
      pluginEnrollment: info.capabilities?.pluginEnrollment === true && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url),
      signedUpdates: info.capabilities?.signedUpdates === true && peer.deviceId === info.deviceId && isPrivatePeerUrl(peer.url) };
  }
  async function enrollSharedPlugins(value) {
    await start();
    let repository;
    try { repository = normalizeEnrollmentRepository(value); }
    catch { throw fail('请提供 GitHub 仓库地址，例如 https://github.com/owner/repo。'); }
    const trusted = config.packageUpdates;
    const policy = config.pluginSync;
    const receiverDeviceId = config.deviceId;
    if (trusted.mode !== 'follow' || trusted.transport !== 'github' || trusted.repository !== repository || !trusted.publicKey) {
      throw fail('本机还没信任这个仓库的签名更新。仓库地址本身不能授权；请先完成一次设备配对和私有仓库接入。', 412);
    }
    const manager = service('pluginManager');
    if (!manager || typeof manager.setBundleEnabled !== 'function' || typeof manager.listBundles !== 'function' || typeof manager.installBundle !== 'function') {
      throw fail('本机 DSH 插件管理器不可用，未修改配置。', 503);
    }
    if (!config.scopes.skills || !config.autoSyncEnabled) {
      throw fail('本机已关掉技能同步或自动同步，未覆盖你的设置。请明确允许后再开启这两项。', 409);
    }
    if (policy.bundles.length && !policy.sourcePeerId) throw fail('本机正在共享自己的插件清单，没有自动覆盖。', 409);
    const peers = config.peers.filter(peer => peer.enabled && peer.deviceId && isPrivatePeerUrl(peer.url) && tokenValid(secrets.peerTokens[peer.id]));
    if (!peers.length) throw fail('本机还没和主机通过 Tailscale 配对。', 412);
    if (peers.length > 12) throw fail('配对设备太多，无法自动识别唯一主机；本机设置未修改。', 409);
    const offers = (await Promise.all(peers.map(async (peer) => {
      try {
        const info = await probe(peer);
        if (!info.pluginSync || !info.pluginEnrollment || info.scopes.plugins !== true || info.scopes.skills !== true) return null;
        const challenge = newEnrollmentChallenge();
        const { offer } = await remote(peer, `plugin-enrollment?${new URLSearchParams({ repository, challenge })}`, undefined, false, 48 * 1024);
        const bundles = verifyEnrollmentOffer(offer, { repository, deviceId: info.deviceId, receiverDeviceId, challenge, publicKey: trusted.publicKey });
        return { peer, bundles };
      } catch (err) {
        lifetime.signal.throwIfAborted();
        return null;
      }
    }))).filter(Boolean);
    if (offers.length !== 1) throw fail(offers.length ? '有多个设备通过了主机验证，没有自动选择。' : '没有找到可验证的主机。请确认主机已在线、启用共享并更新到支持自动接入的版本。', 409);
    const { peer, bundles } = offers[0];
    if (!bundles.length) throw fail('主机还没有共享兼容的插件，未修改本机设置。', 409);
    await exclusive(async () => {
      const current = config.peers.find(entry => entry.id === peer.id);
      if (syncing.active || updates.isApplying() || config.packageUpdates !== trusted || config.pluginSync !== policy || config.deviceId !== receiverDeviceId
        || !config.scopes.skills || !config.autoSyncEnabled || !current?.enabled || current.url !== peer.url || current.deviceId !== peer.deviceId || !tokenValid(secrets.peerTokens[current.id])) {
        throw fail('本机设置刚刚发生变化，未覆盖。请让本机 Agent 重试。', 409);
      }
      if (policy.sourcePeerId && policy.sourcePeerId !== peer.id) throw fail('本机已跟随另一台插件主机，没有自动替换。', 409);
      const approved = [...new Set([...policy.bundles, ...bundles])].sort();
      if (approved.length > MAX_PLUGIN_SELECTION) throw fail('允许的插件数量超过上限，未修改本机设置。', 409);
      const next = configChanges(config, { scopes: { plugins: true }, pluginSync: { sourcePeerId: peer.id, bundles: approved, syncVersions: true } });
      if (!config.scopes.plugins || !policy.syncVersions || policy.sourcePeerId !== peer.id || JSON.stringify(policy.bundles) !== JSON.stringify(approved)) await saveConfig(next);
    });
    // Only the requested scopes are touched; never run a broad all-peer sync.
    const sync = async scope => {
      try {
        const r = await syncPeer(peer.id, { scope });
        return { ok: r.ok, pulled: r.pulled[scope], pushed: r.pushed[scope], error: r.error, ...(scope === 'plugins' && { results: r.pluginResults ?? [] }) };
      } catch (err) { return { ok: false, error: errText(err) }; }
    };
    const plugins = await sync('plugins');
    const skills = await sync('skills');
    return { ok: true, configured: true, repository, source: peer.name, bundles, plugins, skills };
  }
  async function fetchPluginChoices(id) {
    await start();
    const peer = getPeer(id);
    if (!peer.enabled || !peer.deviceId || !isPrivatePeerUrl(peer.url)) throw fail('A paired Tailscale source is required', 403);
    const info = await probe(peer);
    if (!info.pluginSync || info.scopes.plugins !== true) throw fail('这台来源电脑还没开启可信插件同步。', 403);
    const { selection } = await remote(peer, 'plugin-selection', undefined, false, 48 * 1024);
    if (!Array.isArray(selection) || selection.length > MAX_PLUGIN_SELECTION) throw fail('Invalid peer plugin selection', 502);
    const seen = new Set();
    for (const row of selection) {
      if (!object(row) || !isValidPluginBundleName(row.name) || !validVersion(row.version) || typeof row.enabled !== 'boolean' || seen.has(row.name)) {
        throw fail('Invalid peer plugin selection', 502);
      }
      seen.add(row.name);
    }
    return selection.map(({name, version, enabled}) => ({name, version, enabled}));
  }
  async function checkBootstrapPublisher(origin, trust) {
    if (!nodeIdValid(trust?.nodeId) || !nodeIdValid(trust.receiverNodeId)) return false;
    if (updateTestOptions?.bootstrapPublisherCheck) return await updateTestOptions.bootstrapPublisherCheck(origin, trust) === true;
    return checkTailnetDestination(origin,trust);
  }
  async function checkTailnetDestination(origin, trust) {
    const host = new URL(peerUrl(origin)).hostname.replace(/^\[|\]$/g, '');
    if (!tailscaleIP(host)) return false;
    for (const value of Object.values(os.networkInterfaces()).flat()) {
      if (value?.internal || !tailscaleIP(value?.address)) continue;
      const result = await verifyBootstrapIdentity({socket:{localAddress:value.address, remoteAddress:host}}, {signal:lifetime.signal});
      if (result && (!trust || (result.nodeId === trust.nodeId && result.publisherNodeId === trust.receiverNodeId))) return true;
    }
    return false;
  }
  async function describeBootstrapReceiver() {
    await start();
    if (!bootstrapFresh || !runningVersion) throw fail('No fresh bootstrap installation is running', 409);
    return { deviceId:config.deviceId, version:runningVersion };
  }
  async function adoptBootstrap(input) {
    await describeBootstrapReceiver();
    const { repository, origin, publicKey, nodeId, receiverNodeId, device, bundles, token, signal } = input;
    signal?.throwIfAborted();
    const trusted = { nodeId, receiverNodeId };
    if (!idValid(device?.id) || device.id === config.deviceId || !/^dshs_[a-f0-9]{32}$/.test(token)
      || !Array.isArray(bundles) || !bundles.length || bundles.length > MAX_PLUGIN_SELECTION || bundles.some(name=>!isValidPluginBundleName(name))
      || !await checkBootstrapPublisher(origin,trusted)) throw fail('Invalid or non-Tailscale bootstrap publisher', 403);
    const credentials = service('credentials');
    const repoCredential = await credentials?.readRecord?.(githubUpdateCredentialKey(repository,'follow'));
    if (!isGithubUpdateToken(repoCredential?.key) || repoCredential.kind !== 'api-key' || storageFallback || !credentials?.modifyRecord) throw fail('Protected bootstrap credential storage unavailable', 503);
    const peer = { id:randomUUID(), deviceId:device.id, name:boundedText(device.name,255)??device.id, url:peerUrl(origin), enabled:true, receiverBootstrap:trusted, lastStatus:'ok' };
    await exclusive(async()=>{
      signal?.throwIfAborted();
      if (!bootstrapFresh || syncing.active || config.peers.length || config.authorizedClients.length || config.serverEnabled
        || config.packageUpdates.mode !== 'off' || config.scopes.sessions || config.scopes.models || config.scopes.plugins || !config.scopes.skills) {
        throw fail('Local DSH sync configuration changed during bootstrap',409);
      }
      const configured = configChanges(config, { scopes:{plugins:true}, packageUpdates:{mode:'follow',transport:'github',repository,publicKey},
        pluginSync:{sourcePeerId:peer.id,bundles,syncVersions:true} });
      const record = await credentials.modifyRecord(TOKEN_KEY, async current => {
        if (current?.kind !== 'grant' || !object(current.payload)) throw fail('Protected pairing store not ready', 503);
        return { kind:'grant',payload:{...current.payload,peerTokens:{...current.payload.peerTokens,[peer.id]:token}} };
      });
      if (record?.kind !== 'grant' || record.payload?.peerTokens[peer.id] !== token) throw fail('Pairing credential write not verified',503);
      secrets = record.payload;
      await saveConfig({...configured,peers:[peer]});
      bootstrapFresh = false;
      restartTimer();
    });
    const sync = async scope => {
      try {
        const results = new Map();
        let ok = true;
        let pulled = 0;
        for (let pass=0;pass<(scope==='plugins'?Math.min(bundles.length,8):1);pass++) {
          if (signal?.aborted) break;
          const r = await syncPeer(peer.id,{scope});
          ok &&= r.ok;
          pulled += r.pulled[scope];
          if (scope==='plugins') for (const row of r.pluginResults??[]) results.set(row.name,row);
          if (!(r.pluginResults??[]).some(row=>row.reason==='version-budget')) break;
        }
        return { ok:ok&&!signal?.aborted,pulled,...(scope==='plugins'&&{results:[...results.values()]}) };
      } catch { return {ok:false,pulled:0}; }
    };
    const plugins = await sync('plugins');
    const skills = await sync('skills');
    scheduleUpdates(true);
    return {configured:true,plugins,skills};
  }
  async function updatePeerStatus(peer, status) {
    await saveConfig({ ...config, peers: config.peers.map(x => x.id === peer.id && x.url === peer.url ? { ...x, ...status } : x) });
  }
  async function displayExchange(peer, info, push, selected) {
    const allowed = () => !lifetime.signal.aborted && info.deviceDisplay && info.sessionDevices && info.scopes.sessions===true
      && config.scopes.sessions && config.peers.some(p=>p.id===peer.id && p.url===peer.url && p.enabled && p.deviceId===info.deviceId && !p.receiverBootstrap)
      && sessionDevices.groupFor(info.deviceId);
    if (!allowed()) return;
    let body;
    if (push) {
      const packet = await sessionDevices.packet(info.deviceId,selected);
      if (!packet) return;
      const signature = await updates.attestDisplay(packet);
      if (!signature || JSON.stringify(allowed())!==JSON.stringify(packet.members)) return;
      body = {packet,signature};
    }
    const reply = await remote(peer,'device-display',body,false,4096);
    if (!allowed() || reply.deviceId!==info.deviceId || reply.display?.deviceId!==info.deviceId) return;
    const d=reply.display;
    if (!['recognized','local','fromSource','lastOnSource'].every(k=>Number.isSafeInteger(d[k]) && d[k]>=0 && d[k]<=1e7)) return;
    return {recognized:d.recognized,local:d.local,fromSource:d.fromSource,lastOnSource:d.lastOnSource,
      namesMatch:d.namesMatch===true,sidebar:d.sidebar===true,rendered:d.rendered===true};
  }
  async function sendDisplay(id) {
    await start();
    const peer = getPeer(id);
    if (!peer.enabled || !sessionDevices.groupFor(peer.deviceId) || !isPrivatePeerUrl(peer.url)) throw fail('No shared directory for this paired device',403);
    const info = await probe(peer);
    const display = await displayExchange(peer,info,true);
    return {ok:!!display,version:info.pluginVersion,display:display??null};
  }
  async function labelDevice({deviceId,label,environment,share}) {
    await start();
    const saved = await sessionDevices.setLabel(deviceId,label,environment,share);
    if (typeof share!=='boolean' || !config.autoSyncEnabled) return saved;
    const targets = config.peers.filter(p=>p.enabled && isPrivatePeerUrl(p.url) && sessionDevices.groupFor(p.deviceId));
    // An explicit name change needs no session transfer. A missed delivery
    // will be retried during ordinary reconciliation, not by a second timer.
    for (const peer of targets) void sendDisplay(peer.id).catch(()=>{});
    return {...saved,queued:targets.length>0};
  }
  async function testPeer(id) {
    await start();
    const peer = getPeer(id);
    let info;
    try {
      const blocked = needsTunnel(peer) && tunnelBlock(await tunnelStatus());
      if (blocked) return { ok: false, blocked: 'tailscale', error: blocked };
      info = await probe(peer);
    } catch (err) { return { ok: false, error: errText(err) }; }
    await exclusive(() => updatePeerStatus(peer, { lastSeenPlatform: info.platform, lastSeenOsLabel: info.osLabel,
      lastSeenPluginVersion: info.pluginVersion, lastSeenUpdateMode: info.updateMode }));
    const display = await displayExchange(peer,info,false).catch(()=>undefined);
    return { ok: true, ...info, ...(display && {display}) };
  }

  function plan(local, manifest, scopes, attachmentSync, delayed) {
    const actions = [];
    const keys = (list) => Array.isArray(list) ? list.filter(attachmentKeyValid) : [];
    if (scopes.sessions && attachmentSync && Array.isArray(manifest.sessions)) {
      const byId = new Map(manifest.sessions.map(entry => [entry?.id, entry]));
      const done = new Set();
      // A plain-text follow-up can produce a newer remote log but still lack
      // old local images. Backfill in either direction before merging logs.
      for (const mine of local.sessions) {
        const there = byId.get(mine.id);
        if (!mine.attachments || !there?.attachments) continue;
        const herePresent = new Set(keys(mine.attachments.available));
        const therePresent = new Set(keys(there.attachments.available));
        const hereAbsent = new Set(keys(mine.attachments.absent));
        const repair = (direction, key, unavailable = false) => {
          const token = `${direction}:${key}${unavailable ? ':absent' : ''}`;
          if (done.has(token)) return;
          done.add(token);
          actions.push({ kind: 'attachments', id: mine.id, direction, key, item: mine, unavailable });
        };
        for (const key of keys(there.attachments.absent)) {
          if (herePresent.has(key)) repair('push', key);
          else if (hereAbsent.has(key)) repair('pull', key, true);
        }
        for (const key of hereAbsent) if (therePresent.has(key)) repair('pull', key);
      }
    }
    const pair = (kind, keyFn, choose) => {
      if (!Array.isArray(manifest[kind])) throw fail(`Invalid peer ${kind} manifest`, 502);
      const a = new Map(local[kind].map(x => [keyFn(x), x]));
      const b = new Map(manifest[kind].map(x => [keyFn(x), x]));
      for (const id of new Set([...a.keys(), ...b.keys()])) {
        const mine = a.get(id), theirs = b.get(id);
        const direction = !mine ? 'pull' : !theirs ? 'push' : choose(mine, theirs);
        if (direction) actions.push({ kind, id, direction, item: direction === 'push' ? mine : theirs,
          target: direction === 'push' ? theirs : mine,
          knownAttachments: kind === 'sessions' ? keys((direction === 'push' ? theirs : mine)?.attachments?.available) : [] });
      }
    };
    if (scopes.sessions) pair('sessions', x => {
      if (!idValid(x?.id)) throw fail('Invalid session in manifest', 502);
      return x.id;
    }, (a, b) => {
      const newer = b.eventCount > a.eventCount || (b.eventCount === a.eventCount && numberTime(b.lastEventTime) > numberTime(a.lastEventTime));
      if (a.contentHash === b.contentHash && a.workspaceListed === false && b.workspaceListed === true) return 'pull';
      if (a.contentHash === b.contentHash && a.workspaceListed === true && b.workspaceListed === false) return 'push';
      if (a.contentHash === b.contentHash && (a.protectedFlags || b.protectedFlags || (!!a.pinned === !!b.pinned && !!a.archived === !!b.archived))) return null;
      return newer ? 'pull' : 'push';
    });
    if (scopes.skills) pair('skills', x => {
      validateSkill(x?.root, x?.relPath);
      return `${x.root}:${x.relPath}`;
    }, (a, b) => {
      if (a.sha256 === b.sha256) return null;
      if (b.mtimeMs > a.mtimeMs + 1500) return 'pull';
      if (a.mtimeMs > b.mtimeMs + 1500) return 'push';
      return b.mtimeMs > a.mtimeMs ? 'pull' : null;
    });
    if (scopes.models) {
      if (!object(manifest.models) || typeof manifest.models.hash !== 'string') throw fail('Invalid peer models manifest', 502);
      if (local.models.hash !== manifest.models.hash) {
        const localHas = hasModelContent(local.models);
        const remoteHas = manifest.models.hasContent !== undefined ? Boolean(manifest.models.hasContent) : true;
        const direction = !localHas && remoteHas ? 'pull'
          : localHas && !remoteHas ? 'push'
          : numberTime(manifest.models.updatedAt) > local.models.updatedAt ? 'pull' : 'push';
        actions.push({ kind: 'models', id: 'config', direction, item: direction === 'push' ? local.models : manifest.models,
          target: direction === 'push' ? manifest.models : local.models });
      }
    }
    // An unstable relay must not let a long queue of large session files
    // starve skills. Repair missing context before trying to merge its log.
    const priority = { skills: 0, models: 1, attachments: 2, sessions: 3 };
    // Move a timed-out log and its repairs together. This lets unrelated
    // sessions proceed even if three attachments time out every round.
    const retryOrder = new Map([...delayed].map((id, index) => [id, index + 1]));
    const rank = action => action.kind === 'sessions' || action.kind === 'attachments' ? retryOrder.get(action.id) ?? 0 : 0;
    // Finish small updates before an initial, potentially multi-MiB transfer.
    // Older peers omit logBytes; leave their pulls in the middle tier.
    const weight = action => {
      if (action.kind !== 'sessions') return 0;
      if (Array.isArray(action.item.attachments?.available) && action.item.attachments.available.some(key => !action.knownAttachments.includes(key))) return 3;
      return action.item.logBytes < 65536 ? 0 : action.item.logBytes >= 512 * 1024 ? 2 : 1;
    };
    return actions.sort((a, b) => rank(a) - rank(b)
      || priority[a.kind] - priority[b.kind]
      || weight(a) - weight(b)
      || (a.kind === 'sessions' ? numberTime(b.item.lastEventTime) - numberTime(a.item.lastEventTime) : 0));
  }
  async function transfer(peer, info, { kind, id, direction, item, target, key, knownAttachments, unavailable, version }, report) {
    const pull = direction === 'pull';
    const generation = chunkGeneration;
    const token = secrets.peerTokens[peer.id];
    const current = () => {
      lifetime.signal.throwIfAborted();
      checkSession(id, version);
      if (!info.sessionChunks) return;
      if (generation !== chunkGeneration || !config.scopes.sessions || !config.peers.some(p => p.id === peer.id && p.deviceId === info.deviceId && p.url === peer.url
          && p.enabled === peer.enabled && p.receiverBootstrap === undefined) || secrets.peerTokens[peer.id] !== token) throw fail('Session transfer no longer authorized', 403);
    };
    const exchange = async (route, body, known = []) => {
      current();
      if (!info.sessionChunks) return remote(peer, route, body, true, LIMIT, known);
      const request = async (path, value, limit = CHUNK_LIMIT) => {
        current();
        const response = await remote(peer, path, value, true, limit, known);
        current();
        return response;
      };
      if (!pull) return chunks.send(route, body, request, report);
      const slot = `out:${peer.id}:${peer.deviceId}:${digest(token).toString('hex')}:${version}:${route.split('?')[0]}`;
      return chunks.receive(slot, route, request, report);
    };
    if (kind === 'attachments' || kind === 'sessions') current();
    if (kind === 'attachments') {
      if (unavailable) throw fail('两台电脑都缺少同一个原附件，暂时无法恢复该会话的完整上下文。', 404);
      const route = `session-attachment/${id}/${key}`;
      const ref = await sessionAttachment(item, key);
      if (pull) {
        const { attachment } = await exchange(route);
        return exclusiveTransferWrite(() => {
          current();
          return importAttachment(ref, attachment, service('attachments'), lifetime.signal);
        });
      }
      const attachment = await encodeAttachment(ref, service('attachments'), lifetime.signal);
      return (await exchange(route, { attachment })).result;
    }
    if (kind === 'sessions') {
      const route = `session/${id}`;
      const base = info.sessionDelta && validSessionBase(target) ? { contentHash: target.contentHash, eventCount: target.eventCount } : undefined;
      if (pull) {
        const query = new URLSearchParams();
        if (info.attachmentSync) query.set('attachments', 'true');
        if (info.sessionDevices) query.set('devices', '1');
        if (base) { query.set('base', base.contentHash); query.set('count', String(base.eventCount)); }
        const { session } = await exchange(query.size ? `${route}?${query}` : route, undefined, info.attachmentSync ? knownAttachments : []);
        if (session?.id !== id) throw fail('Peer session ID mismatch');
        if (session.delta !== undefined && (!base || session.delta?.contentHash !== base.contentHash || session.delta?.eventCount !== base.eventCount)) throw fail('Unexpected session delta');
        return importSession(session, info.deviceName, info.attachmentSync, Boolean(base), info.deviceId, info.sessionDevices, current);
      }
      return (await exchange(route, { session: await outgoingSession(item, info.attachmentSync, knownAttachments, base, info.sessionDevices && info.deviceId), sourceDeviceName: config.deviceName })).result;
    }
    if (kind === 'skills') {
      if (pull) {
        const query = new URLSearchParams({ root: item.root, path: item.relPath });
        const { skill } = await remote(peer, `skill?${query}`, undefined, true);
        if (skill?.root !== item.root || skill?.relPath !== item.relPath) throw fail('Peer skill path mismatch');
        return importSkill(skill, target?.sha256 ?? null);
      }
      const skill = await readSkillFile({ ...skillOptions(), root: item.root, relPath: item.relPath });
      if (skill.sha256 !== item.sha256) throw fail('技能已变更，等待下一轮核对。', 409);
      return (await remote(peer, 'skill', { skill }, true)).result;
    }
    if (pull) return importModels((await remote(peer, 'models')).models, target.hash, info.deviceId);
    if ((await localModels(false)).hash !== item.hash) throw fail('模型设置已变更，等待下一轮核对。', 409);
    return (await remote(peer, 'models', { models: modelBundle(item) })).result;
  }
  async function runPeer(peer, dryRun, scope, lane = syncing, change) {
    const record = { id: randomUUID(), startedAt: Date.now(), peerId: peer.id, peerName: peer.name, dryRun,
      ...(change && { changedOnly: true, scope }),
      ok: true, pulled: counts(), pushed: counts(), forkedSessions: 0, skipped: 0, error: null, notes: [] };
    let info;
    Object.assign(lane, { active: true, phase: 'hello', peerId: peer.id, detail: peer.name, progress: 0 });
    try {
      info = await probe(peer);
      lane.phase = 'manifest';
      if (change && !info.scopes[scope]) return;
      if (change && scope === 'plugins' && !config.pluginSync.sourcePeerId) {
        if (info.pluginNotice) await remote(peer, 'plugin-notice', {});
        return;
      }
      const scopes = Object.fromEntries(kinds.map(k => [k, (!scope || scope === k) && config.scopes[k] && info.scopes[k] === true]));
      scopes.plugins = scopes.plugins && info.pluginSync && config.pluginSync.sourcePeerId === peer.id && config.pluginSync.bundles.length > 0;
      if (scope && !scopes[scope]) throw fail(`Sync for ${scope} must be enabled on both devices`, 403);
      const query = new URLSearchParams();
      if (dryRun) query.set('dryRun', 'true');
      if (scope) query.set('scope', scope);
      if (scopes.sessions && info.attachmentSync) query.set('attachments', 'true');
      const matchDevices = scopes.sessions && info.sessionDevices && !dryRun && !change;
      if (matchDevices) query.set('devices', '1');
      const selectedIds = change && scope === 'sessions' ? change.ids : undefined;
      if (selectedIds && info.sessionDelta) for (const id of selectedIds) query.append('id', id);
      const [manifest, local] = await Promise.all([remote(peer, query.size ? `manifest?${query}` : 'manifest'), localManifest(scopes, !dryRun, info.attachmentSync, selectedIds, matchDevices)]);
      if (manifest.device?.id && manifest.device.id !== info.deviceId) throw fail('Peer identity changed during sync');
      // Also enforce locally: old peers return their entire manifest. Never
      // interpret a deliberately omitted local session as a missing session.
      if (selectedIds && Array.isArray(manifest.sessions)) manifest.sessions = manifest.sessions.filter(x => selectedIds.has(x?.id));
      const blocked = new Set();
      if (scopes.sessions) {
        if (manifest.blockedSessionIds !== undefined && (!Array.isArray(manifest.blockedSessionIds)
            || !manifest.blockedSessionIds.every(id => typeof id === 'string'))) throw fail('Invalid blocked session manifest', 502);
        for (const id of [...sessions.blockedIds(), ...managing, ...(manifest.blockedSessionIds ?? [])]) blocked.add(id);
        for (const row of local.sessions) if (row.epoch !== epoch(row.id)) blocked.add(row.id);
        for (const side of [local, manifest]) if (Array.isArray(side.sessions)) side.sessions = side.sessions.filter(row => !blocked.has(row?.id));
      }
      const delayed = delayedSessions.get(peer.id) ?? new Set();
      const planned = plan(local, manifest, scopes, info.attachmentSync, delayed).filter(action =>
        (peer.receiverBootstrap === undefined || action.direction === 'pull') && (!change || (action.direction === 'push'
          && !(scope === 'sessions' && delayed.has(action.id)))));
      const remaining = [], completeForks = new Map();
      const lookup = selectedIds && (async id => {
        if (!idValid(id) || blocked.has(id) || blockedSession(id)) return [];
        const query = new URLSearchParams({ scope: 'sessions', id });
        if (info.attachmentSync) query.set('attachments', 'true');
        if (dryRun) query.set('dryRun', 'true');
        const extra = await remote(peer, `manifest?${query}`);
        if (extra.device?.id !== info.deviceId) throw fail('Peer identity changed during sync');
        if (extra.blockedSessionIds?.includes(id)) blocked.add(id);
        return !blocked.has(id) && Array.isArray(extra.sessions) ? extra.sessions.filter(row => row?.id === id) : [];
      });
      for (const action of planned) {
        const push = action.direction === 'push';
        if (action.kind === 'sessions' || action.kind === 'attachments') {
          action.version = epoch(action.id);
          if (blockedSession(action.id) || (action.kind === 'sessions' && action.target && validSessionBase(action.item)
              && blocked.has(forkId(action.id, push ? config.deviceName : info.deviceName, action.item.contentHash)))) continue;
        }
        const name = push ? config.deviceName : info.deviceName;
        const proof = action.kind === 'sessions' && info.sessionDelta && manifest.device?.id === info.deviceId
          && await verifiedFork(action, push ? manifest.sessions : local.sessions, name, lookup);
        if (proof) {
          if (proof.bothComplete) completeForks.set(proof.fork, action.direction);
          record.verifiedForks = (record.verifiedForks ?? 0) + 1;
          record.skipped++;
        } else if (action.kind !== 'sessions' || !action.target || !validSessionBase(action.item)
            || !blocked.has(forkId(action.id, name, action.item.contentHash))) remaining.push(action);
      }
      // Object identity ties this decision to the exact manifest row proved
      // above. Never silence a continued copy or a missing-attachment repair.
      const actions = remaining.filter(action => {
        const direction = completeForks.get(action.item);
        if (!direction || action.kind !== 'sessions' || action.target || action.direction === direction) return true;
        record.skipped++;
        return false;
      });
      if (scopes.sessions && !dryRun) {
        if (matchDevices && Array.isArray(manifest.sessions)) {
          const byId = new Map(local.sessions.map(s => [s.id, s]));
          for (const entry of manifest.sessions) {
            const ours = byId.get(entry.id);
            if (entry.deviceTags && ours && ours.contentHash === entry.contentHash) {
              await sessionDevices.received(ours.id, ours.facts, info.deviceId, entry.deviceTags, true);
            }
          }
        }
        const ids = new Set(actions.filter(a => a.kind === 'sessions' || a.kind === 'attachments').map(a => a.id));
        if (!change) for (const id of delayed) if (!ids.has(id)) delayed.delete(id);
        delayedSessions.set(peer.id, delayed);
      }
      if (dryRun) record.items = actions.map(({ kind, id, direction }) => ({ kind, id, direction }));
      if (scopes.plugins) {
        try {
          const { selection } = await remote(peer, 'plugin-selection', undefined, false, 48 * 1024);
          if (!Array.isArray(selection) || selection.length > MAX_PLUGIN_SELECTION) throw fail('Invalid peer plugin selection', 502);
          if (dryRun) {
            const allowed = new Set(config.pluginSync.bundles);
            record.pluginCandidates = selection.filter(row => allowed.has(row?.name)).length;
          } else if (config.scopes.plugins && config.pluginSync.sourcePeerId === peer.id) {
            const isStillAllowed = ({ name }, versionAction) => !lifetime.signal.aborted && config.scopes.plugins
              && config.pluginSync.sourcePeerId === peer.id && config.peers.some(candidate => candidate.id === peer.id && candidate.deviceId === info.deviceId && candidate.enabled)
              && config.pluginSync.bundles.includes(name) && (!versionAction || config.pluginSync.syncVersions);
            const allowVersionAttempt = (item) => {
              if (!isStillAllowed(item) || !config.pluginSync.syncVersions) return false;
              let failures = 0;
              let last;
              // The persisted history also suppresses loops after a hot reload.
              for (const past of history) {
                if (!Array.isArray(past.pluginResults) || past.peerId !== peer.id) continue;
                const row = past.pluginResults.find(x => x.name === item.name && x.version === item.version && x.enabled === item.enabled);
                if (!row) continue;
                if (row.status === 'applied' || row.status === 'unchanged') break;
                if (!row.versionAction) continue;
                last ??= past.finishedAt;
                failures++;
              }
              return !last || Date.now() - last >= Math.min(24 * 60, 5 * 2 ** Math.min(failures - 1, 9)) * 60_000;
            };
            const result = await applyPluginSelection(service('pluginManager'), config.pluginSync.bundles, selection, {
              syncVersions: config.pluginSync.syncVersions, isStillAllowed, allowVersionAttempt,
            });
            record.pulled.plugins = result.changed;
            record.pluginResults = result.results;
            if (result.reason || result.results.some(row => row.status === 'failed')) throw fail('部分插件没有同步，详情请看同步记录。');
          }
        } catch (err) {
          lifetime.signal.throwIfAborted();
          record.ok = false;
          record.error ??= errText(err);
          record.notes.push(`plugins: ${errText(err)}`);
        }
      }
      let consecutiveNetworkErrors = 0;
      const repaired = new Map();
      const superseded = new Set();
      for (let index = 0; index < actions.length; index++) {
        const action = actions[index];
        lifetime.signal.throwIfAborted();
        if (action.version !== undefined && (blockedSession(action.id) || action.version !== epoch(action.id))) { record.skipped++; continue; }
        if (!scope && lanes.get(peer.id) === lane && (action.kind === 'sessions' || action.kind === 'attachments')) {
          const fresh = changes.takeDue(peer.id);
          if (fresh) {
            // Re-plan just the edits. Do not replay an obsolete transfer for
            // the same log from the older manifest, even if delivery failed.
            for (const id of fresh.ids) if (!delayed.has(id)) superseded.add(id);
            const results = await runChangedScopes(peer, lane, fresh);
            if (results.some(r => r && !r.ok)) {
              record.ok = false;
              record.error ??= '部分新变动未传输，请查看变动同步记录。';
            }
          }
          if (superseded.has(action.id)) { record.skipped++; continue; }
        }
        Object.assign(lane, { phase: action.direction, detail: `${action.kind}: ${action.id}`, progress: Math.floor(index * 100 / actions.length) });
        const dest = action.direction === 'pull' ? record.pulled : record.pushed;
        if (action.kind === 'sessions' && action.target?.active === true) { record.skipped++; continue; }
        if (dryRun) { dest[action.kind]++; continue; }
        const wait = lanes.get(peer.id) === lane && backoff.remaining(peer, info, action);
        if (wait) {
          const message = `对端暂不支持续传，大文件稍后重试（约 ${Math.ceil(wait / 60000)} 分钟），也可手动同步。`;
          record.ok = false;
          record.error ??= message;
          record.pending = (record.pending ?? 0) + 1;
          if (record.notes.length < 20) record.notes.push(`${action.kind}: ${action.id}: ${message}`);
          continue;
        }
        try {
          // The manifest predates the backfill. Don't transfer the same
          // objects again when merging this log later in the same round.
          const key = `${action.direction}:${action.id}`;
          if (action.kind === 'sessions' && repaired.has(key)) action.knownAttachments = repaired.get(key).concat(action.knownAttachments);
          const result = await transfer(peer, info, action, (offset, size, resumed) => {
            const mib = n => (n / 1048576).toFixed(2);
            lane.detail = `${action.kind} · ${mib(offset)} / ${mib(size)} MiB${resumed ? ' ↻' : ''} · ${action.id}`;
            lane.progress = Math.floor((index + offset / size) * 100 / actions.length);
            // Yield the lane periodically instead of starving fresh changes
            // behind a multi-hour relay upload. Keep the verified checkpoint.
            if (Date.now() - record.startedAt >= 180_000) {
              delayed.delete(action.id);
              delayed.add(action.id);
              throw fail(`已确认 ${mib(offset)} / ${mib(size)} MiB，等待下一轮续传。`, 408);
            }
          });
          const status = result?.status;
          if (!status || /^(error|failed|invalid|rejected)$/.test(status)) throw fail('Transfer did not succeed');
          if (!status.startsWith('skip')) backoff.done(peer, action);
          if (action.kind === 'sessions' && !status.startsWith('skip')) delayed.delete(action.id);
          if (action.kind === 'attachments' && (status === 'imported' || status === 'unchanged')) {
            if (!repaired.has(key)) repaired.set(key, []);
            repaired.get(key).push(action.key);
          }
          consecutiveNetworkErrors = 0;
          if (/^(skip|unchanged|identical|noop)/.test(status)) record.skipped++;
          else dest[action.kind]++;
          if (action.kind === 'sessions' && /fork/.test(status)) record.forkedSessions++;
        } catch (err) {
          record.ok = false;
          record.error ??= errText(err);
          if (record.notes.length < 20) record.notes.push(`${action.kind}: ${action.id}: ${errText(err)}`);
          record.pending = (record.pending ?? 0) + 1;
          consecutiveNetworkErrors = networkFailure(err) ? consecutiveNetworkErrors + 1 : 0;
          if (consecutiveNetworkErrors && (action.kind === 'sessions' || action.kind === 'attachments')) {
            backoff.failed(peer, info, action, err.wireBytes);
            delayed.delete(action.id);
            delayed.add(action.id);
          }
          if (consecutiveNetworkErrors >= 3 && index + 1 < actions.length) {
            record.error = '连续 3 次传输超时或断开。已传输的内容已保留，剩余项目可在网络恢复后继续同步。';
            record.pending += actions.length - index - 1;
            break;
          }
        }
      }
      if (scopes.sessions && !dryRun && (!change || record.pushed.sessions>0) && sessionDevices.groupFor(info.deviceId)) {
        try {
          const result = await displayExchange(peer,info,true,selectedIds);
          if (result) record.deviceDisplay = result;
          else record.notes.push('对端尚未确认设备标记，请检查其同步插件版本。');
        } catch { record.notes.push('设备标记未送达，下一轮自动重试。会话传输结果单独记录。'); }
      }
      lane.progress = 100;
    } catch (err) { record.ok = false; record.error = errText(err); }
    record.finishedAt = Date.now();
    if (change && record.ok && !record.skipped && !Object.values(record.pushed).some(Boolean) && !record.pluginResults?.length) return record;
    if (!dryRun && !lifetime.signal.aborted) await exclusive(async () => {
      // Keep the last reconciliation visible even after a burst of edits.
      let recentChanges = 0;
      const next = [record, ...history].filter(r => !r.changedOnly || ++recentChanges <= 24).slice(0, 40);
      await atomicJson(historyFile, next);
      history = next;
      if (change) return;
      await updatePeerStatus(peer, { lastStatus: record.ok ? 'ok' : 'error', ...(record.ok && { lastSyncAt: record.finishedAt }), lastError: record.error,
        ...(info && { lastSeenPlatform: info.platform, lastSeenOsLabel: info.osLabel, lastSeenPluginVersion: info.pluginVersion, lastSeenUpdateMode: info.updateMode }) });
    });
    return record;
  }
  async function runChangedScopes(peer, lane, task) {
    const results = [];
    for (const scope of ['skills', 'models', 'sessions', 'plugins']) {
      lifetime.signal.throwIfAborted();
      if (config.scopes[scope] && task.scopes.has(scope)) results.push(await runPeer(peer, false, scope, lane, task));
    }
    return results;
  }
  // Automatic work is single-flight per peer, not per installation. Keep
  // manual sync, maintenance and plugin upgrades mutually exclusive with it.
  async function autoPeer(id, task) {
    const peer = config.peers.find(row => row.id === id && row.enabled);
    if (!peer || lifetime.signal.aborted || !config.autoSyncEnabled || lanes.has(id)) return;
    const lane = { ...idle(), active: true, peerId: id, phase: 'starting', detail: peer.name };
    lanes.set(id, lane);
    if (!syncing.active) syncing = lane;
    try {
      if (needsTunnel(peer)) {
        const status = await tunnelStatus();
        if (tunnelBlock(status) || (task.recovery && !status.connected)) { waitingForTunnel.add(id); return; }
        waitingForTunnel.delete(id);
      }
      if (peer.receiverBootstrap !== undefined) {
        for (const scope of ['skills', 'plugins']) {
          lifetime.signal.throwIfAborted();
          if (config.scopes[scope]) await runPeer(peer, false, scope, lane);
        }
      } else if (task.full) await runPeer(peer, false, undefined, lane);
      else await runChangedScopes(peer, lane, task);
    } finally {
      lanes.delete(id);
      if (syncing === lane) syncing = lanes.values().next().value ?? idle();
      if (waitingForTunnel.size) watchRecovery(); else clearRecovery();
    }
  }
  async function run(ids, options) {
    await start();
    if (options.dryRun !== undefined && typeof options.dryRun !== 'boolean') throw fail('Invalid dryRun');
    if (options.scope !== undefined && !kinds.includes(options.scope)) throw fail('Invalid sync scope');
    if (syncing.active || updates.isApplying()) throw fail('Sync or plugin update already in progress', 409);
    const peers = ids ? ids.map(getPeer) : config.peers.filter(x => x.enabled);
    syncing = { ...idle(), active: true, phase: 'starting' };
    try {
      const results = [];
      const status = peers.some(needsTunnel) ? await tunnelStatus() : null;
      for (const peer of peers) {
        lifetime.signal.throwIfAborted();
        if (needsTunnel(peer)) {
          const blocked = tunnelBlock(status);
          if (blocked) {
            results.push({ ok: false, peerId: peer.id, peerName: peer.name, dryRun: options.dryRun === true, error: blocked });
            continue;
          }
          if (!options.dryRun) waitingForTunnel.delete(peer.id);
        }
        if (peer.receiverBootstrap !== undefined) {
          for (const scope of options.scope ? [options.scope] : ['skills','plugins']) {
            if (!['skills','plugins'].includes(scope)) throw fail('This paired source only allows plugins and skills',403);
            if (config.scopes[scope]) results.push(await runPeer(peer, options.dryRun === true, scope));
          }
        } else results.push(await runPeer(peer, options.dryRun === true, options.scope));
      }
      return results;
    } finally {
      syncing = idle();
      if (waitingForTunnel.size) watchRecovery();
      else clearRecovery();
    }
  }
  const syncPeer = async (id, options = {}) => (await run([id], options))[0];
  const syncAllPeers = (options = {}) => run(null, options);
  async function repairSessions() {
    await start();
    if (syncing.active || updates.isApplying()) throw fail('Sync or plugin update already in progress', 409);
    const options = sessionOptions();
    if (!options.workspaceRegistry || !options.agents?.list) throw fail('本机会话服务尚未就绪，请稍后重试。', 503);
    syncing = { ...idle(), active: true, phase: 'repair' };
    try {
      return await exclusiveTransferWrite(() => repairLegacySyncedSessions({ ...options, blockedSession, signal: lifetime.signal }));
    } finally { syncing = idle(); }
  }
  return { start, dispose, mail, getState, getUpdateState: updates.state, updateConfig, changeGithubUpdateToken, setMapping, addOrUpdatePeer, importPairingCode, removePeer, testPeer, syncPeer, syncAllPeers, repairSessions,
    screenEntry, invite, invitations: async () => { await start(); return invitations(); },
    pickDevices: async () => { await start(); return picker.devices(); },
    pairPicked: async input => { await start(); return picker.pair(input); },
    ...(quickTest && { testInviteInbound: req => quick.inbound(req) }),
    setSessionAccess: async body => { await start(); return management.setAccess(body); },
    manageSessions: async body => { await start(); return management.manage(body); },
    sessionDevices: async () => { await start(); return sessionDevices.view(); },
    labelDevice,
    sendDisplay, noteRendered: body=>sessionDevices.noteRendered(body),
    localMessage: async (id, event) => { await start(); return sessionDevices.local(id, event); },
    fetchPluginChoices, enrollSharedPlugins, describeBootstrapReceiver, adoptBootstrap,
    createOrRefreshPairingCode, clearPairingCode, discoverPeerByCode, pairWithCode, revokeClient,
    tailscaleStatus: tunnelStatus,
    tailscaleInstall: () => tailscale.install(),
    tailscaleStart: () => tailscale.start(),
    tailscaleLogin: () => tailscale.login(),
    exportBundle: () => tailscale.exportBundle() };
}
