import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, managementSafe: true });
const denied = () => fail('请在目标设备上为本机授权会话管理，并检查两端会话同步及私网配对。', 403);
const changed = () => fail('设备配对、权限或会话已变更，请刷新列表核对。', 409);
const nonce = () => randomBytes(16).toString('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sign = (key, role, ...fields) => createHmac('sha256', key).update(JSON.stringify(['dsh/session-management/v1', role, ...fields])).digest('hex');
const valid = (actual, expected) => typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual)
  && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
const host = origin => new URL(origin).hostname.replace(/^\[|\]$/g, '');
const ip = address => {
  if (!address || address.includes('%')) return null;
  const value = address.replace(/^::ffff:(?=\d+\.)/i, '');
  try { return value.includes(':') ? host(`http://[${value}]/`) : value; } catch { return null; }
};
const loopback = address => address === '127.0.0.1' || address === '::1';

export function createManagementTransport({ config, secrets, saveConfig, exclusive, serialize, remote, readJsonBody,
  idValid, optionalOrigin, privateIp, signal, sessions, invalidate }) {
  const challenges = new Map();
  signal.addEventListener('abort', () => challenges.clear(), { once: true });

  function pair(deviceId, state = config()) {
    if (signal.aborted || !state.serverEnabled || !state.scopes.sessions || !idValid(state.deviceId)
        || !idValid(deviceId) || state.deviceId === deviceId) return null;
    const clients = state.authorizedClients.filter(c => c.deviceId === deviceId);
    const peers = state.peers.filter(p => p.deviceId === deviceId);
    if (clients.length !== 1 || peers.length !== 1) return null;
    const [client] = clients, [peer] = peers;
    if (client.bootstrap !== undefined || peer.receiverBootstrap !== undefined || peer.mailOutgoingOnly || peer.managementUnpaired
        || peer.enabled !== true || peer.mailPair !== client.mailPair || !optionalOrigin(peer.url)
        || optionalOrigin(client.url) !== optionalOrigin(peer.url) || !privateIp(host(peer.url))
        || state.authorizedClients.filter(c => c.id === client.id).length !== 1 || state.peers.filter(p => p.id === peer.id).length !== 1) return null;
    const { clientTokens, peerTokens, serverToken } = secrets();
    const incoming = clientTokens[client.id], outgoing = peerTokens[peer.id];
    const tokens = [...Object.values(clientTokens), ...Object.values(peerTokens), serverToken];
    if (![incoming, outgoing].every(t => typeof t === 'string' && /^dshs_[0-9a-f]{32}$/.test(t) && tokens.filter(v => v === t).length === 1)) return null;
    const generation = hash(['management', state.deviceId, deviceId, client.id, peer.id, peer.url, peer.mailPair, peer.mailEpoch, incoming, outgoing]);
    const grant = client.management?.generation === generation && hex(client.management.grant) ? client.management.grant : null;
    return { client, peer, generation, grant, incoming, outgoing };
  }
  // Never carry a grant through disable/re-enable, token rotation, or pairing replacement.
  function prune(state) {
    return { ...state, authorizedClients: state.authorizedClients.map(client => {
      if (!Object.hasOwn(client, 'management') || pair(client.deviceId, state)?.grant) return client;
      const { management, ...rest } = client;
      return rest;
    }) };
  }
  function access(client) {
    const p = pair(client.deviceId);
    return { managementEligible: Boolean(p), canManage: Boolean(p?.grant) };
  }
  function setAccess({ clientId, enabled }) {
    if (!idValid(clientId) || typeof enabled !== 'boolean') throw fail('请选择设备及授权状态。');
    return exclusive(async () => {
      const state = config();
      const client = state.authorizedClients.find(c => c.id === clientId);
      if (!client) throw fail('未找到已配对设备。', 404);
      const p = pair(client.deviceId);
      if (enabled && !p) throw denied();
      const { management, ...rest } = client;
      const next = enabled ? { ...rest, management: { generation: p.generation, grant: p.grant ?? nonce() } } : rest;
      await saveConfig({ ...state, authorizedClients: state.authorizedClients.map(c => c === client ? next : c) });
      return { ok: true, clientId, ...access(next) };
    });
  }
  function authorized(req, client) {
    const p = client && pair(client.deviceId);
    const from = ip(req.socket?.remoteAddress), to = ip(req.socket?.localAddress);
    if (!p?.grant || p.client.id !== client.id || !privateIp(from) || !privateIp(to) || from !== host(p.peer.url)
        || loopback(from) !== loopback(to) || (!loopback(from) && from === to)) return null;
    return p;
  }
  function hello(req, client, request) {
    const p = authorized(req, client);
    const capabilities = { sessionManagement: 1, manageAllowed: Boolean(p) };
    if (p && hex(request)) {
      const challenge = nonce();
      const now = Date.now();
      for (const [key, item] of challenges) if (item.expires <= now) challenges.delete(key);
      while (challenges.size >= 128) challenges.delete(challenges.keys().next().value);
      challenges.set(challenge, { grant: p.grant, expires: now + 60_000, to: ip(req.socket.localAddress) });
      const key = hash(['duplex', p.incoming, p.outgoing]);
      capabilities.challenge = challenge;
      capabilities.proof = sign(key, 'hello', client.deviceId, config().deviceId, request, challenge, ip(req.socket.localAddress));
    }
    return capabilities;
  }
  function operation({ action, id, revision, confirm }) {
    if (action === 'list') return { action };
    if (!['archive', 'unarchive', 'trash', 'restore'].includes(action) || !idValid(id) || confirm !== id
        || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw fail('请先刷新并确认所选会话。');
    return { action, id, revision, confirm };
  }
  async function inbound(req, client) {
    const p = authorized(req, client);
    if (!p || req.headers.origin || req.headers['sec-fetch-site'] || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw denied();
    const body = await readJsonBody(req, 4096);
    const { challenge, sourceDeviceId, deviceId } = body;
    const issued = challenges.get(challenge);
    const check = () => {
      const current = authorized(req, client);
      if (!current || current.grant !== p.grant || current.generation !== p.generation || !issued || issued.grant !== p.grant
          || issued.expires <= Date.now() || issued.to !== ip(req.socket.localAddress)
          || sourceDeviceId !== client.deviceId || deviceId !== config().deviceId) throw denied();
    };
    check();
    const op = operation(body);
    const key = hash(['duplex', p.incoming, p.outgoing]);
    if (!valid(body.proof, sign(key, 'request', sourceDeviceId, deviceId, challenge, op))) throw denied();
    challenges.delete(challenge); // consume synchronously, before joining the transfer queue
    return serialize(async () => {
      check();
      let result;
      try {
        if (op.action === 'list') result = { rows: await sessions.list() };
        else {
          invalidate(op.id, true);
          try { result = { row: await sessions.apply({ id: op.id, revision: op.revision, action: op.action }, check) }; }
          finally { invalidate(op.id, false); }
        }
      } catch (err) {
        if (err?.statusCode === 403) throw denied();
        if (err?.statusCode === 503) throw fail('目标设备的会话服务暂不可用，请在目标设备检查。', 503);
        throw changed();
      }
      check();
      return { ok: true, deviceId, ...result, proof: sign(key, 'response', challenge, result) };
    });
  }
  async function manage(body) {
    const { peerId, deviceId } = body;
    const op = operation(body);
    const p = pair(deviceId);
    if (!p || p.peer.id !== peerId) throw denied();
    const sourceDeviceId = config().deviceId;
    const check = () => { if (pair(deviceId)?.generation !== p.generation) throw changed(); };
    const request = nonce();
    const info = await remote(p.peer, `hello?management=${request}`, undefined, false, 16384)
      .catch(() => { throw fail('无法连接目标设备，请检查私网配对及同步服务。', 502); });
    check();
    if (info.protocol !== 1 || info.deviceId !== deviceId) throw changed();
    const caps = info.capabilities;
    if (caps?.sessionManagement !== 1) throw fail('请先更新目标设备上的跨设备同步插件。', 412);
    if (info.scopes?.sessions !== true || caps.manageAllowed !== true) throw denied();
    const key = hash(['duplex', p.outgoing, p.incoming]);
    const { challenge } = caps;
    if (!hex(challenge) || !valid(caps.proof, sign(key, 'hello', sourceDeviceId, deviceId, request, challenge, host(p.peer.url)))) throw changed();
    const proof = sign(key, 'request', sourceDeviceId, deviceId, challenge, op);
    // No retry, including on timeout or a missing acknowledgment.
    const reply = await remote(p.peer, 'session-management', { sourceDeviceId, deviceId, challenge, proof, ...op }, true, 16 * 1024 * 1024)
      .catch(err => {
        if (err.peerStatus === 403) throw denied();
        if (err.peerStatus === 503) throw fail('目标设备的会话服务暂不可用，请在目标设备检查。', 503);
        if (err.peerStatus === 409) throw fail('会话已变更或正在使用，请刷新列表核对。', 409);
        throw fail('无法确认操作结果，请刷新列表核对。', 502);
      });
    check();
    const result = op.action === 'list' ? { rows: reply.rows } : { row: reply.row };
    if (reply.deviceId !== deviceId || !valid(reply.proof, sign(key, 'response', challenge, result))) throw changed();
    if (op.action === 'list') {
      if (!Array.isArray(reply.rows)) throw changed();
      return { ok: true, deviceId, rows: reply.rows.map(publicRow) };
    }
    if (reply.row?.id !== op.id) throw changed();
    return { ok: true, deviceId, row: publicRow(reply.row) };
  }
  function publicRow(row) {
    if (!idValid(row?.id) || typeof row.revision !== 'string' || !/^[a-f0-9]{64}$/.test(row.revision)
        || typeof row.title !== 'string' || typeof row.workspace !== 'string' || !Number.isFinite(row.lastEventTime)
        || !Number.isSafeInteger(row.eventCount) || !['pinned', 'active', 'archived', 'trashed'].every(k => typeof row[k] === 'boolean')) throw changed();
    const { id, title, workspace, lastEventTime, eventCount, archived, pinned, active, trashed, revision } = row;
    return { id, title, workspace, lastEventTime, eventCount, archived, pinned, active, trashed, revision };
  }
  return { access, setAccess, prune, hello, inbound, manage };
}
