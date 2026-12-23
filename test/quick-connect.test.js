import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuickConnect } from '../lib/quick-connect.js';

// Synthetic-only harness: fake Tailscale socket facts, in-memory routing
// between two module instances. No network, no real device state.

const A = { ip: '100.64.0.1', nodeId: 'nA', deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Alice-PC', platform: 'darwin', osLabel: 'macOS' };
const B = { ip: '100.64.0.2', nodeId: 'nB', deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Bob-PC', platform: 'win32', osLabel: 'Windows NT 10.0 x64' };
const C = { ip: '100.64.0.3', nodeId: 'nC', deviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Carol-PC', platform: 'linux', osLabel: 'Linux' };
const byIp = new Map([[A.ip, A], [B.ip, B], [C.ip, C]]);
const devOf = (d) => ({ id: d.deviceId, name: d.name, platform: d.platform, osLabel: d.osLabel });

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function fakeReq({ localAddress, remoteAddress, body, headers = {}, method = 'POST', url = '/sync/v1/pair/invite' }) {
  return {
    method,
    url,
    headers: { 'content-type': 'application/json', ...headers },
    socket: { localAddress, remoteAddress },
    bodyObject: body,
  };
}

function makeSide(self, peer, clock, opts = {}) {
  const commits = new Map();
  let tokenSeq = 0;
  const seenBodies = [];
  const side = { commits, seenBodies, rollbacks: [], config: { serverEnabled: true } };
  const identify = opts.identify || (async (req) => {
    const local = req?.socket?.localAddress;
    const remote = req?.socket?.remoteAddress;
    const remoteNode = byIp.get(remote);
    const localNode = byIp.get(local);
    if (!remoteNode || !localNode || local === remote) return null;
    return { nodeId: remoteNode.nodeId, publisherNodeId: localNode.nodeId };
  });
  const readJsonBody = async (req) => {
    if (Number(req.headers?.['content-length']) > 8192) throw fail(413, 'Request body exceeds limit at secret-path');
    if (req.bodyError) throw req.bodyError;
    return req.bodyObject ?? {};
  };
  const freshToken = opts.freshToken || (() => `dshs_${(++tokenSeq).toString(16).padStart(28, '0')}${self.ip.endsWith('.1') ? 'aaaa' : 'bbbb'}`);
  const commit = opts.commit || (async (info, incomingToken, outgoingToken, check) => {
    check?.();
    if (commits.has(info.deviceId)) throw fail(409, 'Device already paired SECRET-DETAIL');
    assert.match(info.url, /^http:\/\/100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\.\d+\.\d+:38420$/);
    assert.match(incomingToken, /^dshs_[a-f0-9]{32}$/);
    assert.match(outgoingToken, /^dshs_[a-f0-9]{32}$/);
    const row = { id: `peer-${info.deviceId}`, deviceId: info.deviceId, name: info.name, url: info.url, incomingToken, outgoingToken };
    commits.set(info.deviceId, row);
    return { id: row.id, deviceId: row.deviceId, name: row.name };
  });
  // Guarded rollback mock: only the exact new pairing (peer id + both
  // tokens unchanged) is removed, mirroring the engine contract.
  const rollback = opts.rollback || (async (peer, incomingToken, outgoingToken) => {
    side.rollbacks.push({ peer: { ...peer }, incomingToken, outgoingToken });
    const row = commits.get(peer.deviceId);
    if (!row || row.id !== peer.id || row.incomingToken !== incomingToken
      || row.outgoingToken !== outgoingToken) return false;
    commits.delete(peer.deviceId);
    return true;
  });
  const deliverToPeer = async (body) => {
    const target = side.peerSide;
    assert.ok(target, 'peer side not wired');
    return target.qc.inbound(fakeReq({ localAddress: peer.ip, remoteAddress: self.ip, body }));
  };
  const request = opts.request || (async (ip, body) => {
    seenBodies.push({ ip, body });
    assert.equal(ip, peer.ip);
    if (opts.requestHook) return opts.requestHook({ ip, body, deliver: deliverToPeer });
    return deliverToPeer(body);
  });
  const resolveTarget = opts.resolveTarget || (async (dpId) => {
    if (dpId === 'dp_peer') return { ip: peer.ip, selfIp: self.ip, nodeId: peer.nodeId, name: peer.name };
    if (dpId === 'dp_self') return { ip: self.ip, selfIp: self.ip, nodeId: self.nodeId, name: self.name };
    if (dpId === 'dp_wrongnode') return { ip: peer.ip, selfIp: self.ip, nodeId: C.nodeId, name: peer.name };
    throw fail(404, 'not in picker SECRET');
  });
  const qc = createQuickConnect({
    signal: opts.signal,
    config: () => side.config,
    device: () => devOf(self),
    port: 38420,
    ready: opts.omitReady ? undefined : (opts.ready || (() => true)),
    resolveTarget,
    identify,
    readJsonBody,
    freshToken,
    commit,
    rollback,
    request,
    now: () => clock.t,
  });
  side.qc = qc;
  return side;
}

function pairAB(clock, optsA = {}, optsB = {}) {
  const a = makeSide(A, B, clock, optsA);
  const b = makeSide(B, A, clock, optsB);
  a.peerSide = b;
  b.peerSide = a;
  return { a, b };
}

const rejectsWith = async (promise, statusCode, pattern) => {
  await assert.rejects(promise, (err) => {
    assert.equal(err.statusCode, statusCode, err?.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};
const empty = { ok: true, incoming: [], outgoing: [] };

test('happy path: explicit invite + accept commits both directions, tokens cross-match', async () => {
  const clock = { t: 1_000_000 };
  const { a, b } = pairAB(clock);

  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(invite.ok, true);
  assert.match(invite.id, /^[a-f0-9]{32}$/);
  const offerBody = a.seenBodies[0].body;
  assert.deepEqual(Object.keys(offerBody).sort(), ['device', 'inviteId', 'kind', 'nonce']);
  assert.match(offerBody.nonce, /^[a-f0-9]{32}$/);
  assert.notEqual(offerBody.nonce, invite.id);
  assert.equal(JSON.stringify(invite).includes(offerBody.nonce), false, 'nonce not exposed to UI');
  assert.equal(a.commits.size, 0);
  assert.equal(b.commits.size, 0);

  const bList = b.qc.list();
  assert.equal(bList.ok, true);
  assert.deepEqual(bList.outgoing, []);
  assert.equal(bList.incoming.length, 1);
  assert.deepEqual(Object.keys(bList.incoming[0]).sort(), ['expiresAt', 'id', 'ip', 'name']);
  assert.equal(bList.incoming[0].id, invite.id);
  assert.equal(bList.incoming[0].ip, A.ip);
  assert.equal(bList.incoming[0].expiresAt, clock.t + 300_000);
  const listText = JSON.stringify(b.qc.list()) + JSON.stringify(a.qc.list());
  assert.equal(listText.includes(offerBody.nonce), false);
  assert.equal(listText.includes(A.nodeId), false);
  assert.equal(listText.includes(B.nodeId), false);
  assert.equal(a.qc.list().outgoing[0].name, B.name, 'outgoing name from local resolveTarget fact');

  const accept = await b.qc.action({ action: 'accept', id: invite.id });
  assert.equal(accept.ok, true);
  assert.equal(accept.id, invite.id);
  assert.equal(JSON.stringify(accept).includes(offerBody.nonce), false);

  const aCommit = a.commits.get(B.deviceId);
  const bCommit = b.commits.get(A.deviceId);
  assert.ok(aCommit && bCommit);
  assert.equal(aCommit.incomingToken, bCommit.outgoingToken, 'A incoming = token A minted for B');
  assert.equal(aCommit.outgoingToken, bCommit.incomingToken, 'B returnToken = A outgoing, B incoming');
  assert.notEqual(aCommit.incomingToken, aCommit.outgoingToken);
  assert.equal(aCommit.url, `http://${B.ip}:38420`);
  assert.equal(bCommit.url, `http://${A.ip}:38420`);
  assert.deepEqual(a.qc.list(), empty);
  assert.deepEqual(b.qc.list(), empty);

  // Replay: confirm hits the committed receipt (409, no re-prepare); finish
  // is idempotent (same ack, still one commit); offer replay and a second
  // accept fail. Rollback never fires on the happy path.
  const confirmBody = b.seenBodies.find((e) => e.body.kind === 'confirm').body;
  const finishBody = b.seenBodies.find((e) => e.body.kind === 'finish').body;
  assert.deepEqual(b.seenBodies.map((e) => e.body.kind), ['confirm', 'finish']);
  await rejectsWith(a.qc.inbound(fakeReq({ localAddress: A.ip, remoteAddress: B.ip, body: confirmBody })), 409);
  const finReplay = await a.qc.inbound(fakeReq({ localAddress: A.ip, remoteAddress: B.ip, body: finishBody }));
  assert.equal(finReplay.ok, true);
  assert.equal(a.rollbacks.length, 0);
  assert.equal(b.rollbacks.length, 0);
  await rejectsWith(b.qc.action({ action: 'accept', id: invite.id }), 404);
  await rejectsWith(b.qc.inbound(fakeReq({ localAddress: B.ip, remoteAddress: A.ip, body: offerBody })), 409);
  assert.deepEqual(b.qc.list(), empty);
  assert.equal(a.commits.size, 1);
  assert.equal(b.commits.size, 1);
});

test('strict wire: bad nonce/source/token format rejected without consuming the invite', async () => {
  const clock = { t: 2_000_000 };
  const { a, b } = pairAB(clock);
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const offer = a.seenBodies[0].body;
  const tok = (ch) => `dshs_${ch.repeat(32)}`;

  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: { kind: 'confirm', inviteId: invite.id, nonce: '0'.repeat(32), device: devOf(B), returnToken: tok('f') },
  })), 401);
  assert.equal(a.qc.list().outgoing.length, 1, 'single bad nonce does not burn the invite');

  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: C.ip,
    body: { kind: 'confirm', inviteId: invite.id, nonce: offer.nonce, device: devOf(C), returnToken: tok('e') },
  })), 403);
  assert.equal(a.qc.list().outgoing.length, 1);
  assert.equal(a.commits.size, 0);

  // Non-standard token format, uppercase hex id/nonce, extra field: all 400 pre-claim.
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: { kind: 'confirm', inviteId: invite.id, nonce: offer.nonce, device: devOf(B), returnToken: 'tok123' },
  })), 400);
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: { kind: 'confirm', inviteId: invite.id.toUpperCase(), nonce: offer.nonce, device: devOf(B), returnToken: tok('d') },
  })), 400);
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: { kind: 'confirm', inviteId: invite.id, nonce: offer.nonce, device: devOf(B), returnToken: tok('d'), extra: 1 },
  })), 400);
  assert.equal(a.qc.list().outgoing.length, 1);
  assert.equal(a.commits.size, 0);

  const ok = await b.qc.action({ action: 'accept', id: invite.id });
  assert.equal(ok.ok, true);
  assert.equal(a.commits.size, 1);
  assert.equal(b.commits.size, 1);
});

test('inbound guards: POST-only JSON, query, Sec-Fetch/Origin, content-type, socket, oversized', async () => {
  const clock = { t: 3_000_000 };
  const { a } = pairAB(clock);
  const offer = { kind: 'offer', inviteId: 'ab'.repeat(16), nonce: 'cd'.repeat(16), device: devOf(B) };
  const base = { localAddress: A.ip, remoteAddress: B.ip, body: offer };

  await rejectsWith(a.qc.inbound(fakeReq({ ...base, method: 'GET' })), 405);
  await rejectsWith(a.qc.inbound(fakeReq({ ...base, url: '/sync/v1/pair/invite?x=1' })), 400);
  await rejectsWith(a.qc.inbound(fakeReq({ ...base, url: '/sync/v1/hello' })), 404, /配对码/);
  await rejectsWith(a.qc.inbound(fakeReq({ ...base, headers: { origin: 'https://example.invalid' } })), 403);
  await rejectsWith(a.qc.inbound(fakeReq({ ...base, headers: { 'sec-fetch-site': 'same-origin' } })), 403);
  await rejectsWith(a.qc.inbound(fakeReq({ ...base, headers: { 'content-type': 'text/plain' } })), 400);
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: '192.168.1.9', body: offer,
  })), 403);
  await rejectsWith(a.qc.inbound(fakeReq({ ...base, headers: { 'content-length': '999999' } })), 413, /内容过大/);
  assert.deepEqual(a.qc.list(), empty);

  // Only the engine's real route exists; the old alias path is not served.
  await rejectsWith(a.qc.inbound(fakeReq({
    ...base, url: '/sync/v1/quick-connect/invite', body: { ...offer, inviteId: 'ef'.repeat(16) },
  })), 404, /配对码/);
  assert.deepEqual(a.qc.list(), empty);
});

test('outbound guards: self/wrong-node target, strict offer ack, old peer without route', async () => {
  const clock = { t: 4_000_000 };
  const { a } = pairAB(clock);
  await rejectsWith(a.qc.action({ action: 'invite', id: 'dp_self' }), 403);
  await rejectsWith(a.qc.action({ action: 'invite', id: 'dp_wrongnode' }), 403);
  await rejectsWith(a.qc.action({ action: 'invite', id: 'dp_missing' }), 404, /刷新/);
  assert.deepEqual(a.qc.list(), empty);

  // Ack without device / with wrong inviteId must fail and leave no outgoing.
  const noDevice = makeSide(A, B, clock, {
    request: async (ip, body) => ({ ok: true, inviteId: body.inviteId }),
  });
  await rejectsWith(noDevice.qc.action({ action: 'invite', id: 'dp_peer' }), 502);
  assert.deepEqual(noDevice.qc.list(), empty);
  const wrongAck = makeSide(A, B, clock, {
    request: async () => ({ ok: true, inviteId: '00'.repeat(16), device: devOf(B) }),
  });
  await rejectsWith(wrongAck.qc.action({ action: 'invite', id: 'dp_peer' }), 502);
  assert.deepEqual(wrongAck.qc.list(), empty);

  const old = makeSide(A, B, clock, {
    request: async () => { throw fail(404, 'Cannot POST /sync/v1/pair/invite SECRET'); },
  });
  await assert.rejects(old.qc.action({ action: 'invite', id: 'dp_peer' }), (err) => {
    assert.equal(err.statusCode, 404);
    assert.match(err.message, /配对码/);
    assert.equal(err.message.includes('SECRET'), false, 'external error text is not echoed');
    return true;
  });
  assert.deepEqual(old.qc.list(), empty);
});

test('cancel/decline clear both ends via revoke notice; replayed offer cannot recreate', async () => {
  const clock = { t: 5_000_000 };
  const { a, b } = pairAB(clock);

  const first = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const firstOffer = a.seenBodies.at(-1).body;
  assert.equal(b.qc.list().incoming.length, 1);
  assert.deepEqual(await a.qc.action({ action: 'cancel', id: first.id }), { ok: true, id: first.id });
  assert.deepEqual(a.qc.list(), empty);
  assert.deepEqual(b.qc.list(), empty, 'cancel notice clears peer incoming');
  const revokeBody = a.seenBodies.at(-1).body;
  assert.deepEqual(revokeBody, { kind: 'revoke', inviteId: first.id, nonce: firstOffer.nonce });
  await rejectsWith(b.qc.action({ action: 'accept', id: first.id }), 404);
  await rejectsWith(b.qc.inbound(fakeReq({ localAddress: B.ip, remoteAddress: A.ip, body: firstOffer })), 409);
  assert.deepEqual(b.qc.list(), empty);

  const second = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(b.qc.list().incoming.length, 1);
  // Forged revoke (wrong nonce) must not delete the incoming invite.
  await rejectsWith(b.qc.inbound(fakeReq({
    localAddress: B.ip, remoteAddress: A.ip,
    body: { kind: 'revoke', inviteId: second.id, nonce: '1'.repeat(32) },
  })), 401);
  assert.equal(b.qc.list().incoming.length, 1);
  assert.deepEqual(await b.qc.action({ action: 'decline', id: second.id }), { ok: true, id: second.id });
  assert.deepEqual(b.qc.list(), empty);
  assert.deepEqual(a.qc.list(), empty, 'decline notice clears inviter outgoing');
  assert.equal(a.commits.size + b.commits.size, 0);
});

test('expiry after 5 minutes and clear()', async () => {
  const clock = { t: 6_000_000 };
  const { a, b } = pairAB(clock);
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(b.qc.list().incoming.length, 1);
  clock.t += 300_001;
  assert.deepEqual(b.qc.list(), empty);
  assert.deepEqual(a.qc.list(), empty);
  await rejectsWith(b.qc.action({ action: 'accept', id: invite.id }), 404);

  const again = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(again.ok, true);
  b.qc.clear();
  a.qc.clear();
  assert.deepEqual(b.qc.list(), empty);
  assert.deepEqual(a.qc.list(), empty);
});

test('concurrent accept commits once; existing pairing is never overwritten', async () => {
  const clock = { t: 7_000_000 };
  const { a, b } = pairAB(clock);
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const results = await Promise.allSettled([
    b.qc.action({ action: 'accept', id: invite.id }),
    b.qc.action({ action: 'accept', id: invite.id }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(a.commits.size, 1);
  assert.equal(b.commits.size, 1);

  const again = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const before = b.commits.get(A.deviceId);
  await assert.rejects(b.qc.action({ action: 'accept', id: again.id }), (err) => {
    assert.equal(err.statusCode, 409);
    assert.equal(err.message.includes('SECRET'), false);
    return true;
  });
  assert.equal(b.commits.size, 1);
  assert.equal(b.commits.get(A.deviceId), before);
  assert.equal(a.commits.size, 1);
});

test('ready strictness: undefined return blocks; serverEnabled=false needs explicit ready()===true', async () => {
  const clock = { t: 8_000_000 };
  const loose = makeSide(A, B, clock, { ready: () => undefined });
  loose.peerSide = makeSide(B, A, clock);
  await rejectsWith(loose.qc.action({ action: 'invite', id: 'dp_peer' }), 503);

  const omitted = makeSide(A, B, clock, { omitReady: true });
  omitted.config.serverEnabled = false;
  await rejectsWith(omitted.qc.action({ action: 'invite', id: 'dp_peer' }), 503);

  const { a, b } = pairAB(clock);
  a.config.serverEnabled = false; // explicit ready ()=>true in harness -> allowed
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(invite.ok, true);
  assert.equal(b.qc.list().incoming.length, 1);
});

test('identify gate: unverified concurrent lookups beyond 2 are rejected 429 before identify()', async () => {
  const clock = { t: 9_000_000 };
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const a = makeSide(A, B, clock, {
    identify: async () => { calls++; await gate; return { nodeId: 'nB', publisherNodeId: 'nA' }; },
  });
  const offer = (n) => ({
    kind: 'offer', inviteId: String(n).repeat(32), nonce: 'cd'.repeat(16), device: devOf(B),
  });
  const p1 = a.qc.inbound(fakeReq({ localAddress: A.ip, remoteAddress: B.ip, body: offer(1) }));
  const p2 = a.qc.inbound(fakeReq({ localAddress: A.ip, remoteAddress: B.ip, body: offer(2) }));
  const p3 = a.qc.inbound(fakeReq({ localAddress: A.ip, remoteAddress: B.ip, body: offer(3) }));
  await rejectsWith(p3, 429);
  assert.equal(calls, 2, 'third attempt never reached identify()');
  release();
  assert.equal((await p1).ok, true);
  assert.equal((await p2).ok, true);
  assert.equal(a.qc.list().incoming.length, 2);
});

test('names prefer local facts: identity.name beats claimed device name', async () => {
  const clock = { t: 10_000_000 };
  const { a, b } = pairAB(clock, {}, {
    identify: async (req) => {
      const local = byIp.get(req.socket.localAddress);
      const remote = byIp.get(req.socket.remoteAddress);
      return { nodeId: remote.nodeId, publisherNodeId: local.nodeId, name: 'LocalFactName' };
    },
  });
  await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(b.qc.list().incoming[0].name, 'LocalFactName');
  assert.equal(a.qc.list().outgoing[0].name, B.name, 'outgoing uses resolveTarget name');
});

test('aborted signal disables actions and clears pending invites', async () => {
  const clock = { t: 11_000_000 };
  const controller = new AbortController();
  const { a, b } = pairAB(clock, { signal: controller.signal });
  await a.qc.action({ action: 'invite', id: 'dp_peer' });
  assert.equal(b.qc.list().incoming.length, 1);
  controller.abort();
  assert.deepEqual(a.qc.list(), empty);
  await rejectsWith(a.qc.action({ action: 'invite', id: 'dp_peer' }), 503);
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: { kind: 'offer', inviteId: 'ef'.repeat(16), nonce: '12'.repeat(16), device: devOf(B) },
  })), 503);
});

test('strict action shape: only {action,id}; non-offer 404 is not mapped to old-peer', async () => {
  const clock = { t: 12_000_000 };
  const { a, b } = pairAB(clock);
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  await rejectsWith(b.qc.action({ action: 'accept', id: invite.id, extra: 1 }), 400);
  await rejectsWith(a.qc.action({ action: 'invite', id: 'dp_peer', extra: 1 }), 400);
  await rejectsWith(b.qc.action({ action: 'accept' }), 400);
  await rejectsWith(b.qc.action({ id: invite.id }), 400);
  await rejectsWith(b.qc.action('accept'), 400);
  assert.equal(b.qc.list().incoming.length, 1, 'strict rejection consumes nothing');
  a.qc.clear(); // inviter record gone: confirm 404 must stay generic
  await assert.rejects(b.qc.action({ action: 'accept', id: invite.id }), (err) => {
    assert.equal(err.statusCode, 404);
    assert.doesNotMatch(err.message, /配对码/);
    return true;
  });
  assert.equal(a.commits.size + b.commits.size, 0);
});

test('finish ack lost after inviter commit: bounded verify reports committed, single finish, no rollback', async () => {
  const clock = { t: 13_000_000 };
  let finishSends = 0;
  let verifySends = 0;
  const { a, b } = pairAB(clock, {}, {
    requestHook: async ({ body, deliver }) => {
      if (body.kind === 'finish') {
        finishSends++;
        const ack = await deliver(body);
        if (finishSends === 1) throw new Error('socket reset SECRET');
        return ack;
      }
      if (body.kind === 'verify') verifySends++;
      return deliver(body);
    },
  });
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const accept = await b.qc.action({ action: 'accept', id: invite.id });
  assert.equal(accept.ok, true);
  assert.equal(finishSends, 1, 'no blind finish resend');
  assert.equal(verifySends, 1);
  assert.deepEqual(b.seenBodies.map((e) => e.body.kind), ['confirm', 'finish', 'verify']);
  assert.equal(a.commits.size, 1);
  assert.equal(b.commits.size, 1);
  assert.equal(a.rollbacks.length + b.rollbacks.length, 0);
});

test('finish lost before delivery: verify proves prepared, one proven re-finish succeeds', async () => {
  const clock = { t: 14_000_000 };
  let finishSends = 0;
  let verifySends = 0;
  const { a, b } = pairAB(clock, {}, {
    requestHook: async ({ body, deliver }) => {
      if (body.kind === 'finish') {
        finishSends++;
        if (finishSends === 1) throw new Error('timeout SECRET'); // never delivered
        return deliver(body);
      }
      if (body.kind === 'verify') verifySends++;
      return deliver(body);
    },
  });
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const accept = await b.qc.action({ action: 'accept', id: invite.id });
  assert.equal(accept.ok, true);
  assert.equal(finishSends, 2, 'second finish only after prepared proof');
  assert.equal(verifySends, 1);
  assert.equal(a.commits.size, 1);
  assert.equal(b.commits.size, 1);
  assert.equal(a.rollbacks.length + b.rollbacks.length, 0);
});

test('inviter commit failure at finish: acceptor rolls back its new pairing and aborts', async () => {
  const clock = { t: 15_000_000 };
  let aCommitCalls = 0;
  let captured = {};
  const { a, b } = pairAB(clock, {
    commit: async (info, incoming, outgoing, check) => {
      aCommitCalls++;
      check?.();
      throw fail(409, 'Device already paired SECRET');
    },
  }, {
    requestHook: async ({ body, deliver }) => {
      if (body.kind === 'confirm') {
        const ack = await deliver(body);
        captured = { returnToken: body.returnToken, token: ack.token };
        return ack;
      }
      return deliver(body);
    },
  });
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  await assert.rejects(b.qc.action({ action: 'accept', id: invite.id }), (err) => {
    assert.equal(err.statusCode, 409);
    assert.equal(err.message.includes('SECRET'), false);
    return true;
  });
  assert.equal(aCommitCalls, 1);
  assert.equal(b.rollbacks.length, 1);
  assert.deepEqual(b.rollbacks[0].peer, { id: `peer-${A.deviceId}`, deviceId: A.deviceId, name: A.name });
  assert.equal(b.rollbacks[0].incomingToken, captured.returnToken);
  assert.equal(b.rollbacks[0].outgoingToken, captured.token);
  assert.equal(b.commits.size, 0, 'acceptor side rolled back: no unilateral access left');
  assert.equal(a.commits.size, 0);
  assert.deepEqual(b.qc.list(), empty);
  assert.deepEqual(a.qc.list(), empty);
  const abortBody = b.seenBodies.find((e) => e.body.kind === 'abort')?.body;
  assert.ok(abortBody, 'abort notified');
  assert.equal(abortBody.returnToken, captured.returnToken);
  assert.equal(abortBody.token, captured.token);
});

test('acceptor local commit failure: abort discards prepared tx, inviter never commits', async () => {
  const clock = { t: 16_000_000 };
  let captured = {};
  const { a, b } = pairAB(clock, {}, {
    commit: async () => { throw fail(409, 'already paired SECRET'); },
    requestHook: async ({ body, deliver }) => {
      if (body.kind === 'confirm') {
        const ack = await deliver(body);
        captured = { returnToken: body.returnToken, token: ack.token };
        return ack;
      }
      return deliver(body);
    },
  });
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const offerNonce = a.seenBodies[0].body.nonce;
  await rejectsWith(b.qc.action({ action: 'accept', id: invite.id }), 409);
  assert.equal(a.commits.size, 0, 'confirm only prepared: inviter never committed');
  assert.equal(b.commits.size, 0);
  assert.equal(a.rollbacks.length + b.rollbacks.length, 0, 'nothing to roll back');
  assert.deepEqual(a.qc.list(), empty, 'abort discarded the prepared tx');
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: {
      kind: 'finish', inviteId: invite.id, nonce: offerNonce,
      returnToken: captured.returnToken, token: captured.token,
    },
  })), 404);
});

test('finish ack lost and verify unreachable: bounded retries, both sides roll back via abort', async () => {
  const clock = { t: 17_000_000 };
  let finishSends = 0;
  let verifySends = 0;
  let captured = {};
  const { a, b } = pairAB(clock, {}, {
    requestHook: async ({ body, deliver }) => {
      if (body.kind === 'confirm') {
        const ack = await deliver(body);
        captured = { returnToken: body.returnToken, token: ack.token };
        return ack;
      }
      if (body.kind === 'finish') {
        finishSends++;
        const ack = await deliver(body); // inviter commits...
        if (finishSends === 1) throw new Error('ack lost SECRET'); // ...ack lost
        return ack;
      }
      if (body.kind === 'verify') {
        verifySends++;
        throw new Error('verify unreachable SECRET');
      }
      return deliver(body); // abort still delivered
    },
  });
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  await rejectsWith(b.qc.action({ action: 'accept', id: invite.id }), 502);
  assert.equal(finishSends, 1);
  assert.equal(verifySends, 3, 'bounded verification');
  assert.equal(b.rollbacks.length, 1, 'acceptor rolled back its own new pairing');
  assert.equal(a.rollbacks.length, 1, 'abort rolled back inviter committed pairing');
  assert.equal(a.rollbacks[0].peer.deviceId, B.deviceId);
  assert.equal(a.rollbacks[0].incomingToken, captured.token);
  assert.equal(a.rollbacks[0].outgoingToken, captured.returnToken);
  assert.equal(a.commits.size + b.commits.size, 0, 'no unilateral pairing remains');
  assert.deepEqual(a.qc.list(), empty);
  assert.deepEqual(b.qc.list(), empty);
});

test('concurrent finish during inviter commit: duplicate 409, verify 409, single commit', async () => {
  const clock = { t: 18_000_000 };
  let releaseCommit;
  const gate = new Promise((resolve) => { releaseCommit = resolve; });
  let signalEntered;
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  let commitCalls = 0;
  let finishBody = null;
  let aRef;
  const gatedCommit = async (info, incoming, outgoing, check) => {
    commitCalls++;
    check?.();
    signalEntered();
    await gate;
    const row = {
      id: `peer-${info.deviceId}`, deviceId: info.deviceId, name: info.name,
      url: info.url, incomingToken: incoming, outgoingToken: outgoing,
    };
    aRef.commits.set(info.deviceId, row);
    return { id: row.id, deviceId: row.deviceId, name: row.name };
  };
  const { a, b } = pairAB(clock, { commit: gatedCommit }, {
    requestHook: async ({ body, deliver }) => {
      if (body.kind === 'finish') finishBody = { ...body };
      return deliver(body);
    },
  });
  aRef = a;
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  const accepting = b.qc.action({ action: 'accept', id: invite.id });
  await entered; // inviter inside finish commit; acceptor already committed locally
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip, body: finishBody,
  })), 409);
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip, body: { ...finishBody, kind: 'verify' },
  })), 409);
  releaseCommit();
  assert.equal((await accepting).ok, true);
  assert.equal(commitCalls, 1);
  // Bad-token probe against the committed receipt: 401, receipt survives.
  await rejectsWith(a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip,
    body: { ...finishBody, token: `dshs_${'e'.repeat(32)}` },
  })), 401);
  assert.equal((await a.qc.inbound(fakeReq({
    localAddress: A.ip, remoteAddress: B.ip, body: finishBody,
  }))).ok, true, 'idempotent finish receipt intact');
  assert.equal(commitCalls, 1);
  assert.equal(a.rollbacks.length, 0);
  assert.equal(a.commits.size, 1);
  assert.equal(b.commits.size, 1);
});

test('inviter cancel racing a prepared accept: no commit on either side', async () => {
  const clock = { t: 19_000_000 };
  let aRef;
  const { a, b } = pairAB(clock, {}, {
    requestHook: async ({ body, deliver }) => {
      if (body.kind !== 'confirm') return deliver(body);
      const ack = await deliver(body); // inviter prepared, ack in hand
      await aRef.qc.action({ action: 'cancel', id: body.inviteId });
      return ack;
    },
  });
  aRef = a;
  const invite = await a.qc.action({ action: 'invite', id: 'dp_peer' });
  await rejectsWith(b.qc.action({ action: 'accept', id: invite.id }), 409);
  assert.equal(a.commits.size + b.commits.size, 0);
  assert.equal(a.rollbacks.length + b.rollbacks.length, 0);
  assert.deepEqual(a.qc.list(), empty);
  assert.deepEqual(b.qc.list(), empty);
});
