import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

// Two-click quick connect over an authenticated Tailscale socket. In-memory
// invites only; no network I/O of its own, no grant before the peer owner
// accepts, durable pairing delegated to the injected exclusive `commit`.
// Two-phase commit (both owners have explicitly agreed by then): confirm
// only PREPARES on the inviter (no durable pairing), the acceptor commits
// locally first, then a single idempotent finish commits the inviter.
// Wire (POST JSON, exact keys):
//   offer:   { kind:'offer', inviteId, nonce, device }
//   confirm: { kind:'confirm', inviteId, nonce, device, returnToken }
//   finish:  { kind:'finish', inviteId, nonce, returnToken, token }
//   verify:  { kind:'verify', inviteId, nonce, returnToken, token }
//   abort:   { kind:'abort', inviteId, nonce, returnToken, token }
//   revoke:  { kind:'revoke', inviteId, nonce }
// inviteId/nonce are 32 lowercase hex; tokens are `dshs_` + 32 lowercase hex.
// The acceptor mints `returnToken` (its incoming token); the inviter mints
// its token at prepare time and returns it in the confirm ack. A lost finish
// ack is resolved by bounded verify (prepared|committed), never by blindly
// re-sending finish; a second finish is sent only after verify proves the
// first never landed. On failure the side that already committed rolls back
// ONLY its own new pairing via the injected token-guarded `rollback`, and
// the acceptor aborts (nonce + both tokens) so a prepared/committed inviter
// side is discarded/rolled back instead of left as unilateral access.

const PATHS = new Set(['/sync/v1/pair/invite']); // the only route sync-engine serves
const TTL_MS = 300_000;
const BODY_LIMIT = 8 * 1024;
const MAX_PENDING = 10;
const USED_MAX = 128;
const RATE_WINDOW_MS = 60_000;
const MAX_INVITES_PER_WINDOW = 20;
const MAX_IDENTIFY_INFLIGHT = 2;
const MAX_IDENTIFY_PER_IP_PER_WINDOW = 10;
const MAX_FAILED_CONFIRMS = 3;
const MAX_FINISH_SENDS = 2; // 2nd only after verify proves 'prepared'
const MAX_VERIFY_SENDS = 3;

const TEXT = {
  400: '请求不完整或无效，请重新选择设备后重试。',
  401: '确认信息无效，本次连接已取消。',
  403: '对方身份无法确认，本次连接已拒绝。',
  404: '邀请不存在或已过期，请重新发送邀请。',
  405: '请求方式不正确，本次连接已取消。',
  409: '设备状态有变化，本次连接未完成，请刷新后重试。',
  410: '邀请已过期，请重新发送邀请。',
  413: '请求内容过大，本次连接已拒绝。',
  429: '操作过于频繁或待确认连接过多，请稍后再试。',
  502: '连接未完成，请确认对方在线后重试。',
  503: '本机服务未就绪，请稍后再试。',
};
const OLD_PEER_TEXT = '对方版本不支持快速连接，请重新发送邀请，或使用配对码配对。';
const ALREADY_PAIRED_TEXT = '该设备已配对，本次连接未完成；如需重新配对，请先解除旧配对。';

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const safeFail = (statusCode) => fail(statusCode, TEXT[statusCode] || TEXT[502]);
const errorCode = (err) => {
  const code = Number(err?.statusCode ?? err?.status);
  return Number.isInteger(code) ? code : 0;
};
const HEX32 = /^[a-f0-9]{32}$/;
const TOKEN_RE = /^dshs_[a-f0-9]{32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const isHex32 = (v) => typeof v === 'string' && HEX32.test(v);
const isToken = (v) => typeof v === 'string' && TOKEN_RE.test(v);
const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const exactKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
const timingEqual = (a, b) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const normalizeIp = (raw) => {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  return isIP(ip) === 4 ? ip : null;
};
const isTailscaleIPv4 = (ip) => typeof ip === 'string'
  && /^100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(ip);
const cleanText = (value, max) => typeof value === 'string'
  ? value.replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
const boundedOrNull = (value, max) => cleanText(value, max) || null;

export function createQuickConnect({
  signal, config, device, ready, resolveTarget,
  identify, readJsonBody, freshToken, commit, rollback, request,
  port = 38420, now = () => Date.now(),
} = {}) {
  const peerPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 38420;
  const incoming = new Map();
  const outgoing = new Map();
  const used = new Map(); // inviteId -> tombstone expiry (replay guard)
  const inviteTimes = [];
  const identifyTimes = new Map(); // remoteIp -> attempt timestamps
  let identifyInFlight = 0;

  const nowMs = () => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  const aborted = () => Boolean(signal?.aborted);

  function tombstone(id) {
    used.delete(id);
    used.set(id, nowMs() + TTL_MS);
    while (used.size > USED_MAX) used.delete(used.keys().next().value);
  }
  function destroy(map, record) {
    record.cancelled = true;
    if (map.get(record.id) === record) map.delete(record.id);
    tombstone(record.id);
  }
  function prune() {
    const t = nowMs();
    for (const map of [incoming, outgoing]) {
      for (const record of map.values()) {
        if (record.state !== 'committing' && record.expiresAt <= t) destroy(map, record);
      }
    }
    for (const [id, expiry] of used) if (expiry <= t) used.delete(id);
    while (inviteTimes.length && inviteTimes[0] <= t - RATE_WINDOW_MS) inviteTimes.shift();
    for (const [ip, arr] of identifyTimes) {
      while (arr.length && arr[0] <= t - RATE_WINDOW_MS) arr.shift();
      if (!arr.length) identifyTimes.delete(ip);
    }
  }
  function clear() {
    for (const record of [...incoming.values(), ...outgoing.values()]) record.cancelled = true;
    incoming.clear();
    outgoing.clear();
    used.clear();
    inviteTimes.length = 0;
    identifyTimes.clear();
  }
  if (typeof signal?.addEventListener === 'function') {
    signal.addEventListener('abort', clear, { once: true });
  }

  // ready: omitted means provided-by-test (true). When injected it must return
  // strict `true`. serverEnabled=false passes only with an explicit ready()
  // === true (the production engine's ready performs the strict checks).
  const readyProvided = () => ready !== undefined;
  async function readyValue() {
    if (!readyProvided()) return true;
    try { return typeof ready === 'function' ? await ready() : ready; }
    catch { throw safeFail(503); }
  }
  function readySync() {
    if (!readyProvided()) return { provided: false, value: true };
    try {
      const value = typeof ready === 'function' ? ready() : ready;
      return value && typeof value.then === 'function'
        ? { provided: true, promise: true } : { provided: true, value };
    } catch { throw safeFail(503); }
  }
  async function configLive() {
    if (aborted()) throw safeFail(503);
    try {
      const value = typeof config === 'function' ? await config() : config;
      return value && typeof value === 'object' ? value : {};
    } catch { throw safeFail(503); }
  }
  function configNow() {
    try {
      const value = typeof config === 'function' ? config() : config;
      return value && typeof value === 'object' && !value.then ? value : {};
    } catch { throw safeFail(503); }
  }
  function enabledWith(cfg, rdy) {
    if (rdy.promise) return; // async ready was already awaited before the claim
    if (rdy.provided && rdy.value !== true) throw safeFail(503);
    if (cfg?.serverEnabled === false && !(rdy.provided && rdy.value === true)) {
      throw safeFail(503);
    }
  }
  async function assertUsable() {
    if (aborted()) throw safeFail(503);
    const cfg = await configLive();
    const value = await readyValue();
    if (readyProvided() && value !== true) throw safeFail(503);
    if (cfg.serverEnabled === false && !(readyProvided() && value === true)) {
      throw safeFail(503);
    }
    if (aborted()) throw safeFail(503);
  }
  function assertUsableSync() {
    if (aborted()) throw safeFail(503);
    enabledWith(configNow(), readySync());
  }

  function selfDevice() {
    let value;
    try { value = typeof device === 'function' ? device() : undefined; }
    catch { throw safeFail(503); }
    if (!value || typeof value !== 'object' || !isId(value.id)) throw safeFail(503);
    return {
      id: value.id,
      name: cleanText(value.name, 255) || value.id,
      platform: boundedOrNull(value.platform, 32),
      osLabel: boundedOrNull(value.osLabel, 128),
    };
  }
  async function mintToken() {
    if (typeof freshToken !== 'function') throw safeFail(502);
    let value;
    try { value = await freshToken(); } catch { throw safeFail(502); }
    if (!isToken(value)) throw safeFail(502);
    return value;
  }

  // identify() spawns CLI lookups in production: bound its concurrency and
  // per-source rate before any identity result exists.
  async function identifySocket(req) {
    if (typeof identify !== 'function') throw safeFail(403);
    const t = nowMs();
    const key = normalizeIp(req?.socket?.remoteAddress) || '';
    const arr = (identifyTimes.get(key) || []).filter((v) => v > t - RATE_WINDOW_MS);
    if (arr.length >= MAX_IDENTIFY_PER_IP_PER_WINDOW || identifyInFlight >= MAX_IDENTIFY_INFLIGHT) {
      throw safeFail(429);
    }
    arr.push(t);
    identifyTimes.set(key, arr);
    identifyInFlight++;
    try {
      let identity;
      try { identity = await identify(req, { signal }); } catch { throw safeFail(403); }
      if (!identity || typeof identity !== 'object'
        || !isId(identity.nodeId) || !isId(identity.publisherNodeId)
        || identity.nodeId === identity.publisherNodeId) throw safeFail(403);
      return {
        nodeId: identity.nodeId,
        publisherNodeId: identity.publisherNodeId,
        name: cleanText(identity.name, 255) || null,
      };
    } finally { identifyInFlight--; }
  }
  function assertIdentityMatches(identity, snapshot) {
    if (identity.nodeId !== snapshot.nodeId
      || identity.publisherNodeId !== snapshot.publisherNodeId) throw safeFail(403);
  }

  function socketIps(req) {
    const localIp = normalizeIp(req?.socket?.localAddress);
    const remoteIp = normalizeIp(req?.socket?.remoteAddress);
    if (!isTailscaleIPv4(localIp) || !isTailscaleIPv4(remoteIp) || localIp === remoteIp) {
      throw safeFail(403);
    }
    return { localIp, remoteIp };
  }

  async function readBody(req) {
    if (typeof readJsonBody !== 'function') throw safeFail(502);
    let body;
    try { body = await readJsonBody(req, BODY_LIMIT); }
    catch (err) {
      const code = errorCode(err);
      throw code === 413 ? safeFail(413) : safeFail(400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw safeFail(400);
    return body;
  }

  // Only an offer 404 means "peer too old" (its route does not exist yet);
  // a 404 for confirm/finish/verify/abort is a plain gone invite.
  function mapRequestError(err, kind) {
    const code = errorCode(err);
    if (code === 404 && kind === 'offer') return fail(404, OLD_PEER_TEXT);
    if (code === 401 || code === 403) {
      return fail(403, '对方拒绝了此次快速连接，请确认两台设备已登录同一 Tailscale 网络后重试。');
    }
    if (TEXT[code]) return safeFail(code);
    return fail(502, '对方暂时无法连接，请确认对方在线后重试。');
  }
  async function callRequest(ip, body) {
    if (!isTailscaleIPv4(ip) || typeof request !== 'function') throw safeFail(502);
    let result;
    try { result = await request(ip, body); } catch (err) { throw mapRequestError(err, body?.kind); }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw safeFail(502);
    if (result.ok === false) throw mapRequestError(result, body?.kind);
    return result;
  }

  // Best-effort undo of ONE pairing created by this attempt. The injected
  // rollback must be token-guarded (peer id/deviceId + both tokens exact,
  // unchanged row) so it can never remove a pre-existing/modified pairing.
  async function callRollback(peer, incomingToken, outgoingToken) {
    if (typeof rollback !== 'function' || !peer) return false;
    try { await rollback(peer, incomingToken, outgoingToken); return true; }
    catch { return false; }
  }
  // Transaction authentication shared by finish/verify/abort: the inviter
  // record's nonce, the Tailscale identity/source, and knowledge of both
  // tokens (returnToken minted by the acceptor, token minted by inviter).
  function assertTx(body, record, identity, ips) {
    if (!timingEqual(body.nonce, record.nonce)) throw safeFail(401);
    assertIdentityMatches(identity, record);
    if (ips.remoteIp !== record.ip || ips.localIp !== record.selfIp) throw safeFail(403);
    if (!record.preparedToken || !record.returnToken
      || !timingEqual(body.returnToken, record.returnToken)
      || !timingEqual(body.token, record.preparedToken)) throw safeFail(401);
  }
  const TX_KEYS = ['kind', 'inviteId', 'nonce', 'returnToken', 'token'];
  function validTxBody(body, kind) {
    return exactKeys(body, TX_KEYS) && body.kind === kind
      && isHex32(body.inviteId) && isHex32(body.nonce)
      && isToken(body.returnToken) && isToken(body.token);
  }

  async function callCommit(info, incomingToken, outgoingToken, check) {
    if (typeof commit !== 'function') throw safeFail(502);
    let result;
    try { result = await commit(info, incomingToken, outgoingToken, check); }
    catch (err) {
      const code = errorCode(err);
      if (code === 409) throw fail(409, ALREADY_PAIRED_TEXT);
      throw TEXT[code] ? safeFail(code) : safeFail(502);
    }
    if (!result || typeof result !== 'object' || typeof result.id !== 'string'
      || !result.id || result.id.length > 128 || result.deviceId !== info.deviceId) {
      throw safeFail(502);
    }
    return {
      id: result.id,
      deviceId: info.deviceId,
      name: cleanText(result.name, 255) || info.name,
    };
  }

  // Re-validated inside commit's exclusive section: still claimed by this
  // attempt, not cancelled/expired, still usable at commit time.
  function makeCheck(record, map) {
    return () => {
      if (aborted() || record.cancelled || map.get(record.id) !== record
        || record.state !== 'committing') throw safeFail(409);
      if (record.expiresAt <= nowMs()) throw safeFail(410);
      assertUsableSync();
      return true;
    };
  }

  function wireDevice(value, selfId) {
    if (!exactKeys(value, ['id', 'name', 'platform', 'osLabel'])) throw safeFail(400);
    if (!isId(value.id)) throw safeFail(400);
    if (value.id === selfId) throw safeFail(403);
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 255
      || /[\0-\x1f\x7f]/.test(value.name)) throw safeFail(400);
    const text = (v, max) => {
      if (v === null) return null;
      if (typeof v !== 'string' || v.length > max || /[\0-\x1f\x7f]/.test(v)) {
        throw safeFail(400);
      }
      return v.trim() || null;
    };
    return {
      id: value.id,
      name: value.name.trim(),
      platform: text(value.platform, 32),
      osLabel: text(value.osLabel, 128),
    };
  }
  function ackDevice(result, selfId) {
    try { return wireDevice(result.device, selfId); } catch { throw safeFail(502); }
  }

  function list() {
    prune();
    if (aborted()) return { ok: true, incoming: [], outgoing: [] };
    const pending = (map) => [...map.values()]
      .filter((record) => record.state === 'pending')
      .sort((a, b) => a.expiresAt - b.expiresAt)
      .map((record) => ({
        id: record.id, name: record.name, ip: record.ip, expiresAt: record.expiresAt,
      }));
    return { ok: true, incoming: pending(incoming), outgoing: pending(outgoing) };
  }

  async function invite(input) {
    await assertUsable();
    const dpId = input?.id;
    if (typeof dpId !== 'string' || !dpId || dpId.length > 128
      || /[\s\0-\x1f\x7f]/.test(dpId) || typeof resolveTarget !== 'function') {
      throw typeof resolveTarget !== 'function' ? safeFail(502) : safeFail(400);
    }
    prune();
    if (inviteTimes.length >= MAX_INVITES_PER_WINDOW) throw safeFail(429);
    inviteTimes.push(nowMs());
    let target;
    try { target = await resolveTarget(dpId); }
    catch (err) {
      throw errorCode(err) === 404
        ? fail(404, '所选设备已离线或列表已变化，请刷新后重新选择。')
        : fail(502, '所选设备暂时无法确认，请刷新后重试。');
    }
    const ip = normalizeIp(target?.ip);
    const selfIp = normalizeIp(target?.selfIp);
    if (!isTailscaleIPv4(ip) || !isTailscaleIPv4(selfIp) || ip === selfIp
      || !isId(target?.nodeId)) {
      throw fail(403, '所选设备不是有效的远程设备，请刷新后重新选择。');
    }
    const identity = await identifySocket({
      method: 'POST', url: '/sync/v1/pair/invite',
      headers: { 'content-type': 'application/json' },
      socket: { localAddress: selfIp, remoteAddress: ip },
    });
    if (identity.nodeId !== target.nodeId) throw safeFail(403);
    const self = selfDevice();
    prune();
    // Committed receipts are not pending invites: they must not block a
    // fresh invite to the same device (commit will reject if still paired).
    const active = [...outgoing.values()].filter((record) => record.state !== 'committed');
    if (active.length >= MAX_PENDING) throw safeFail(429);
    if (active.some((record) => record.nodeId === target.nodeId)) {
      throw fail(409, '已向该设备发送邀请，请等待对方确认。');
    }
    let inviteId = randomBytes(16).toString('hex');
    while (used.has(inviteId) || outgoing.has(inviteId) || incoming.has(inviteId)) {
      inviteId = randomBytes(16).toString('hex');
    }
    const nonce = randomBytes(16).toString('hex');
    const record = {
      id: inviteId, state: 'inviting', nonce, ip, selfIp,
      nodeId: target.nodeId, publisherNodeId: identity.publisherNodeId,
      targetDeviceId: null, localName: cleanText(target.name, 255) || null,
      name: cleanText(target.name, 255) || ip,
      expiresAt: nowMs() + TTL_MS, attempts: 0, cancelled: false,
    };
    outgoing.set(inviteId, record);
    let settled = false;
    try {
      const result = await callRequest(ip, { kind: 'offer', inviteId, nonce, device: self });
      if (result.ok !== true || !exactKeys(result, ['ok', 'inviteId', 'device'])
        || result.inviteId !== inviteId) throw safeFail(502);
      const ack = ackDevice(result, self.id);
      if (outgoing.get(inviteId) !== record || record.cancelled) throw safeFail(409);
      record.targetDeviceId = ack.id;
      record.name = record.localName || ack.name;
      record.state = 'pending';
      settled = true;
      return { ok: true, id: inviteId, name: record.name, ip, expiresAt: record.expiresAt };
    } finally {
      if (!settled && outgoing.get(inviteId) === record) destroy(outgoing, record);
    }
  }

  async function accept(input) {
    await assertUsable();
    if (!isHex32(input?.id)) throw safeFail(400);
    prune();
    const record = incoming.get(input.id);
    if (!record) throw safeFail(404);
    if (record.state !== 'pending') throw safeFail(409);
    record.state = 'committing'; // claimed synchronously, before any await below
    try {
      makeCheck(record, incoming)();
      const identity = await identifySocket({
        method: 'POST', url: '/sync/v1/pair/invite',
        headers: { 'content-type': 'application/json' },
        socket: { localAddress: record.localIp, remoteAddress: record.ip },
      });
      assertIdentityMatches(identity, record);
      const self = selfDevice();
      if (self.id === record.remoteDeviceId) throw safeFail(403);
      makeCheck(record, incoming)();
      const returnToken = await mintToken();
      makeCheck(record, incoming)();
      const confirmAck = await callRequest(record.ip, {
        kind: 'confirm', inviteId: record.id, nonce: record.nonce,
        device: self, returnToken,
      });
      if (confirmAck.ok !== true || !exactKeys(confirmAck, ['ok', 'inviteId', 'token', 'device'])
        || confirmAck.inviteId !== record.id || !isToken(confirmAck.token)) throw safeFail(502);
      const ack = ackDevice(confirmAck, self.id);
      if (ack.id !== record.remoteDeviceId) throw safeFail(502);
      const txBody = {
        inviteId: record.id, nonce: record.nonce, returnToken, token: confirmAck.token,
      };
      const notifyAbort = async () => {
        try { await callRequest(record.ip, { kind: 'abort', ...txBody }); }
        catch { /* best effort: inviter prepared tx expires unread otherwise */ }
      };
      const info = {
        deviceId: record.remoteDeviceId,
        name: record.localName || record.claimedName,
        platform: record.remoteDevice.platform,
        osLabel: record.remoteDevice.osLabel,
        url: `http://${record.ip}:${peerPort}`,
      };
      let committed;
      try {
        makeCheck(record, incoming)();
        committed = await callCommit(
          info, returnToken, confirmAck.token, makeCheck(record, incoming),
        );
      } catch (err) {
        // Local commit never landed: discard the inviter's prepared tx.
        await notifyAbort();
        throw err;
      }
      // Acceptor committed FIRST. Any failure below undoes exactly this new
      // pairing (token-guarded rollback) and aborts the inviter tx, so a
      // failed accept never leaves valid unilateral access on either side.
      try {
        let finishSends = 0;
        let verifySends = 0;
        const uncertain = (err) => [429, 502, 503].includes(err?.statusCode);
        let finished = false;
        while (!finished) {
          makeCheck(record, incoming)();
          finishSends++;
          try {
            const res = await callRequest(record.ip, { kind: 'finish', ...txBody });
            if (res.ok !== true || !exactKeys(res, ['ok', 'inviteId', 'device'])
              || res.inviteId !== record.id) throw safeFail(502);
            const finAck = ackDevice(res, self.id);
            if (finAck.id !== record.remoteDeviceId) throw safeFail(502);
            finished = true;
          } catch (err) {
            if (!uncertain(err)) throw err;
            // Ack uncertain: bounded idempotent verify, never blind resend.
            let verdict = null;
            while (verifySends < MAX_VERIFY_SENDS && verdict === null) {
              verifySends++;
              try {
                const v = await callRequest(record.ip, { kind: 'verify', ...txBody });
                if (v.ok !== true || !exactKeys(v, ['ok', 'inviteId', 'status', 'device'])
                  || v.inviteId !== record.id
                  || (v.status !== 'prepared' && v.status !== 'committed')) throw safeFail(502);
                const vAck = ackDevice(v, self.id);
                if (vAck.id !== record.remoteDeviceId) throw safeFail(502);
                verdict = v.status;
              } catch (ve) {
                if (ve?.statusCode === 404) verdict = 'none';
                else if (ve?.statusCode === 400 || ve?.statusCode === 401
                  || ve?.statusCode === 403) throw ve;
                else verdict = null; // 409 transient / uncertain: retry bounded
              }
            }
            if (verdict === 'committed') finished = true;
            else if (verdict === 'prepared' && finishSends < MAX_FINISH_SENDS) continue;
            else throw safeFail(502);
          }
        }
      } catch (err) {
        await callRollback(committed, returnToken, confirmAck.token);
        await notifyAbort();
        throw err;
      }
      return { ok: true, id: record.id, peer: committed };
    } finally {
      if (incoming.get(record.id) === record) destroy(incoming, record);
    }
  }

  // Local permanent revoke first (synchronous, before any await), then one
  // best-effort notification carrying the nonce; failure never rolls back.
  async function revoke(input, map) {
    if (!isHex32(input?.id)) throw safeFail(400);
    prune();
    const record = map.get(input.id);
    if (!record) throw safeFail(404);
    const notice = { kind: 'revoke', inviteId: record.id, nonce: record.nonce };
    const ip = record.ip;
    destroy(map, record);
    try { if (typeof request === 'function') await request(ip, notice); } catch { /* best effort */ }
    return { ok: true, id: record.id };
  }

  async function action(input) {
    // Strict local action shape: exactly { action, id }, nothing else.
    if (!exactKeys(input, ['action', 'id'])) throw safeFail(400);
    prune();
    if (input.action === 'invite') return invite(input);
    if (input.action === 'accept') return accept(input);
    if (input.action === 'decline') return revoke(input, incoming);
    if (input.action === 'cancel') return revoke(input, outgoing);
    throw safeFail(400);
  }

  function handleOffer(body, identity, ips) {
    const self = selfDevice();
    if (!exactKeys(body, ['kind', 'inviteId', 'nonce', 'device']) || body.kind !== 'offer'
      || !isHex32(body.inviteId) || !isHex32(body.nonce)) throw safeFail(400);
    const remote = wireDevice(body.device, self.id);
    prune();
    if (used.has(body.inviteId) || incoming.has(body.inviteId)) {
      throw fail(409, '邀请已失效，请重新发送邀请。');
    }
    if (incoming.size >= MAX_PENDING) throw safeFail(429);
    incoming.set(body.inviteId, {
      id: body.inviteId, state: 'pending', nonce: body.nonce,
      ip: ips.remoteIp, localIp: ips.localIp,
      nodeId: identity.nodeId, publisherNodeId: identity.publisherNodeId,
      remoteDeviceId: remote.id,
      remoteDevice: { platform: remote.platform, osLabel: remote.osLabel },
      claimedName: remote.name, localName: identity.name,
      name: identity.name || remote.name,
      expiresAt: nowMs() + TTL_MS, attempts: 0, cancelled: false,
    });
    return { ok: true, inviteId: body.inviteId, device: self };
  }

  function handleRevoke(body, identity, ips) {
    if (!exactKeys(body, ['kind', 'inviteId', 'nonce']) || body.kind !== 'revoke'
      || !isHex32(body.inviteId) || !isHex32(body.nonce)) throw safeFail(400);
    prune();
    const entry = incoming.has(body.inviteId)
      ? [incoming, incoming.get(body.inviteId)]
      : [outgoing, outgoing.get(body.inviteId)];
    const [map, record] = entry;
    if (!record) throw safeFail(404);
    if (!timingEqual(body.nonce, record.nonce)) throw safeFail(401);
    assertIdentityMatches(identity, record);
    if (ips.remoteIp !== record.ip
      || ips.localIp !== (record.localIp ?? record.selfIp)) throw safeFail(403);
    destroy(map, record);
    return { ok: true, inviteId: record.id };
  }

  async function handleConfirm(body, identity, ips) {
    // Synchronous claim: no await between validation and occupying the record,
    // so a concurrent or replayed confirm can never also commit.
    const self = selfDevice();
    if (!exactKeys(body, ['kind', 'inviteId', 'nonce', 'device', 'returnToken'])
      || body.kind !== 'confirm' || !isHex32(body.inviteId) || !isHex32(body.nonce)
      || !isToken(body.returnToken)) throw safeFail(400);
    const remote = wireDevice(body.device, self.id);
    prune();
    const record = outgoing.get(body.inviteId);
    if (!record) throw safeFail(404);
    if (record.state !== 'pending') throw safeFail(409);
    const failConfirm = (err) => {
      record.attempts++;
      if (record.attempts >= MAX_FAILED_CONFIRMS) destroy(outgoing, record);
      throw err;
    };
    if (!timingEqual(body.nonce, record.nonce)) failConfirm(safeFail(401));
    try {
      assertIdentityMatches(identity, record);
      if (ips.remoteIp !== record.ip || ips.localIp !== record.selfIp
        || remote.id !== record.targetDeviceId) throw safeFail(403);
    } catch (err) { failConfirm(err); }
    // PREPARE ONLY: claim synchronously, mint our token, remember the tx,
    // but commit nothing. The acceptor commits locally first; only finish
    // (after its local commit) may commit here. No grant exists yet.
    record.state = 'preparing';
    try {
      const token = await mintToken();
      if (aborted() || record.cancelled || outgoing.get(record.id) !== record) {
        throw safeFail(409);
      }
      if (record.expiresAt <= nowMs()) throw safeFail(410);
      record.preparedToken = token;
      record.returnToken = body.returnToken;
      record.remoteDevice = { platform: remote.platform, osLabel: remote.osLabel };
      record.remoteName = remote.name;
      record.state = 'prepared';
      return { ok: true, inviteId: record.id, token, device: self };
    } catch (err) {
      if (outgoing.get(record.id) === record) destroy(outgoing, record);
      throw err;
    }
  }

  async function handleFinish(body, identity, ips) {
    const self = selfDevice();
    if (!validTxBody(body, 'finish')) throw safeFail(400);
    prune();
    const record = outgoing.get(body.inviteId);
    if (!record) throw safeFail(404);
    if (record.state === 'committed') {
      // Idempotent receipt: same ack, never a second commit. A bad-token
      // probe must not destroy the committed receipt.
      assertTx(body, record, identity, ips);
      return { ok: true, inviteId: record.id, device: self };
    }
    if (record.state !== 'prepared') throw safeFail(409);
    try { assertTx(body, record, identity, ips); }
    catch (err) {
      record.attempts++;
      if (record.attempts >= MAX_FAILED_CONFIRMS) destroy(outgoing, record);
      throw err;
    }
    record.state = 'committing'; // claimed synchronously after validation
    try {
      const check = makeCheck(record, outgoing);
      check();
      const info = {
        deviceId: record.targetDeviceId,
        name: record.localName || record.remoteName,
        platform: record.remoteDevice.platform,
        osLabel: record.remoteDevice.osLabel,
        url: `http://${record.ip}:${peerPort}`,
      };
      const committed = await callCommit(info, record.preparedToken, record.returnToken, check);
      record.committedPeer = committed;
      record.state = 'committed'; // receipt retained for idempotent verify/finish
      return { ok: true, inviteId: record.id, device: self };
    } catch (err) {
      if (outgoing.get(record.id) === record) destroy(outgoing, record);
      throw err;
    }
  }

  function handleVerify(body, identity, ips) {
    const self = selfDevice();
    if (!validTxBody(body, 'verify')) throw safeFail(400);
    prune();
    const record = outgoing.get(body.inviteId);
    if (!record) throw safeFail(404);
    if (record.state !== 'prepared' && record.state !== 'committed') throw safeFail(409);
    assertTx(body, record, identity, ips);
    return { ok: true, inviteId: record.id, status: record.state, device: self };
  }

  async function handleAbort(body, identity, ips) {
    if (!validTxBody(body, 'abort')) throw safeFail(400);
    prune();
    const record = outgoing.get(body.inviteId);
    if (!record) throw safeFail(404);
    if (record.state !== 'prepared' && record.state !== 'committed') throw safeFail(409);
    assertTx(body, record, identity, ips);
    if (record.state === 'committed') {
      // Acceptor declares it did not complete (it rolled its own side back):
      // undo ONLY this attempt's new, still-token-identical pairing.
      await callRollback(record.committedPeer, record.preparedToken, record.returnToken);
    }
    destroy(outgoing, record);
    return { ok: true, inviteId: record.id };
  }

  async function inbound(req) {
    prune();
    if (aborted()) throw safeFail(503);
    let parsed;
    try { parsed = new URL(typeof req?.url === 'string' ? req.url : '', 'http://localhost'); }
    catch { throw fail(404, OLD_PEER_TEXT); }
    if (parsed.search || parsed.hash) throw safeFail(400);
    if (!PATHS.has(parsed.pathname)) throw fail(404, OLD_PEER_TEXT);
    if (req?.method !== 'POST') throw safeFail(405);
    const headers = req?.headers && typeof req.headers === 'object' ? req.headers : null;
    if (!headers) throw safeFail(400);
    const lowered = new Map(Object.entries(headers)
      .map(([key, value]) => [key.toLowerCase(), value]));
    for (const key of lowered.keys()) {
      if (key === 'origin' || key.startsWith('sec-fetch-')) throw safeFail(403);
    }
    if (String(lowered.get('content-type') || '').split(';')[0].trim().toLowerCase()
      !== 'application/json') throw safeFail(400);
    const ips = socketIps(req);
    await assertUsable();
    const identity = await identifySocket(req);
    const body = await readBody(req);
    if (body.kind === 'offer') return handleOffer(body, identity, ips);
    if (body.kind === 'confirm') return handleConfirm(body, identity, ips);
    if (body.kind === 'finish') return handleFinish(body, identity, ips);
    if (body.kind === 'verify') return handleVerify(body, identity, ips);
    if (body.kind === 'abort') return handleAbort(body, identity, ips);
    if (body.kind === 'revoke') return handleRevoke(body, identity, ips);
    throw safeFail(400);
  }

  return { list, action, inbound, clear };
}
