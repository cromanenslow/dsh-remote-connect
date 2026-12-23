// Node 24: node --test test/chunk-transport.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_BYTES as C, packTransfer, readChunk } from '../lib/session-chunks.js';
import { createChunkTransport } from '../lib/chunk-transport.js';

const MiB = 1024 * 1024;
// JSON overhead of {"x":"..."} is 8 bytes, so this packs to exactly `size`.
const bodyOf = (size) => ({ x: 'a'.repeat(size - 8) });
const netErr = () => Object.assign(new Error('connection lost'), { networkFailure: true });
const modeOf = (path) => new URL(path, 'http://fixture').searchParams.get('chunks');
const isInvalid = (status) => (e) => e.statusCode === status && e.message === 'Invalid session transfer checkpoint';
const fresh = () => createChunkTransport(new AbortController().signal);

// In-memory stand-in for the engine's authenticated request(): routes by the
// chunks= mode suffix to a server-side transport, like sync-engine does.
function pushRequest(server, key, commit, seen = {}) {
  seen.probes = 0; seen.appends = [];
  return async (path, value) => {
    const mode = modeOf(path);
    if (mode === 'probe') { seen.probes++; return server.upload(key, 'probe', value, commit); }
    if (mode === 'append') {
      seen.appends.push(value.offset);
      if (seen.beforeAppend) await seen.beforeAppend(value);
      const reply = await server.upload(key, 'append', value, commit);
      if (seen.afterAppend) await seen.afterAppend(value, reply);
      return reply;
    }
    throw new Error(`unexpected push route ${path}`);
  };
}

test('offer/download: snapshot is released promptly after the tail chunk', () => {
  const t = fresh(), body = bodyOf(2 * C + 10);
  const reply = t.offer('k', body);
  assert.equal(reply.ok, true);
  assert.equal(reply.transfer.size, 2 * C + 10);
  assert.match(reply.transfer.sha256, /^[a-f0-9]{64}$/);
  assert.equal(t.download('k', reply.transfer.sha256, '0').chunk.offset, 0);
  assert.equal(t.download('k', reply.transfer.sha256, String(C)).chunk.offset, C);
  const tail = t.download('k', reply.transfer.sha256, String(2 * C));
  assert.equal(Buffer.from(tail.chunk.data, 'base64').length, 10);
  // Tail served: the retained snapshot is gone, not held for the full TTL.
  assert.throws(() => t.download('k', reply.transfer.sha256, String(2 * C)), isInvalid(409));
  assert.throws(() => t.download('k', reply.transfer.sha256, '0'), isInvalid(409));
});

test('offer/download: small bodies pass through and bad probes keep the snapshot usable', () => {
  const t = fresh();
  assert.deepEqual(t.offer('small', { x: 1 }), { x: 1 });
  assert.throws(() => t.download('small', 'a'.repeat(64), '0'), isInvalid(409));
  const { transfer } = t.offer('k', bodyOf(2 * C + 10));
  const wrongSha = (transfer.sha256[0] === '0' ? '1' : '0') + transfer.sha256.slice(1);
  assert.throws(() => t.download('k', wrongSha, '0'), isInvalid(409));
  for (const bad of ['', '00', '-1', '1.0', ' 0', 'x']) {
    assert.throws(() => t.download('k', transfer.sha256, bad), isInvalid(400), bad);
  }
  // Aligned-but-out-of-range and unaligned offsets come from readChunk (400).
  assert.throws(() => t.download('k', transfer.sha256, String(3 * C)), (e) => e.statusCode === 400); // beyond EOF
  assert.throws(() => t.download('k', transfer.sha256, '1'), (e) => e.statusCode === 400); // unaligned
  assert.equal(t.download('k', transfer.sha256, '0').chunk.offset, 0); // still alive
});

test('offer: the 17th snapshot evicts the oldest instead of growing without bound', () => {
  const t = fresh(), body = bodyOf(2 * C + 10);
  let sha;
  for (let i = 0; i < 17; i++) sha = t.offer(`k${i}`, body).transfer.sha256;
  assert.throws(() => t.download('k0', sha, '0'), isInvalid(409));
  assert.equal(t.download('k16', sha, '0').chunk.offset, 0);
  assert.equal(t.download('k1', sha, '0').chunk.offset, 0);
});

test('clear(): drops snapshots and incoming checkpoints, is idempotent, transport stays usable', async () => {
  const t = fresh(), body = bodyOf(2 * C + 10), packed = packTransfer(body);
  const { transfer } = t.offer('out', body);
  const commit = async () => ({ ok: true, result: { status: 'imported' } });
  assert.deepEqual(await t.upload('in', 'append', readChunk(packed, 0), commit), { ok: true, next: C });
  t.clear();
  t.clear(); // second call is a no-op
  assert.throws(() => t.download('out', transfer.sha256, '0'), isInvalid(409));
  assert.deepEqual(await t.upload('in', 'probe', { size: packed.size, sha256: packed.sha256 }, commit), { ok: true, next: 0 });
  // Usable again immediately (e.g. a fresh transfer after re-pairing).
  const again = t.offer('out', body);
  assert.equal(t.download('out', again.transfer.sha256, '0').chunk.offset, 0);
});

test('abort signal still clears retained snapshots', () => {
  const controller = new AbortController();
  const t = createChunkTransport(controller.signal);
  const { transfer } = t.offer('k', bodyOf(2 * C + 10));
  controller.abort();
  assert.throws(() => t.download('k', transfer.sha256, '0'), (e) => e.name === 'AbortError');
});

test('send: delivers multi-chunk body, commits once, resumes from confirmed offset', async () => {
  const server = fresh(), client = fresh();
  const body = { ok: true, session: { id: 's1', text: 'b'.repeat(2 * C + 100) } };
  const packed = packTransfer(body);
  let commits = 0, committedValue;
  const commit = async (value) => { commits++; committedValue = value; return { ok: true, result: { status: 'imported' } }; };
  // Seed the server checkpoint with the first chunk, as a prior round would.
  assert.deepEqual(await server.upload('slot', 'append', readChunk(packed, 0), commit), { ok: true, next: C });
  const seen = {};
  const reports = [];
  const ack = await client.send('session/s1', body, pushRequest(server, 'slot', commit, seen),
    (offset, size, resumed) => reports.push([offset, size, resumed]));
  assert.equal(ack.ok, true);
  assert.equal(ack.next, packed.size);
  assert.equal(ack.result.status, 'imported');
  assert.equal(commits, 1);
  assert.deepEqual(committedValue, body);
  assert.deepEqual(seen.appends, [C, 2 * C]); // first chunk not resent
  assert.deepEqual(reports[0], [C, packed.size, true]);
});

test('send: small bodies use the plain route once, without chunk modes', async () => {
  const client = fresh(), calls = [];
  const request = async (path, value) => { calls.push([path, value]); return { ok: true, result: { status: 'imported' } }; };
  const reply = await client.send('session/s1', { session: { id: 's1' } }, request, () => assert.fail('no report'));
  assert.equal(reply.result.status, 'imported');
  assert.deepEqual(calls.map(([path]) => path), ['session/s1']);
});

test('send: lost final ACK throws without re-probing or re-committing the tail', async () => {
  const server = fresh(), client = fresh();
  const body = { session: { id: 's1', text: 'c'.repeat(2 * C) } };
  const packed = packTransfer(body);
  let commits = 0, tailAttempts = 0, dropped = false;
  const commit = async () => { commits++; return { ok: true, result: { status: 'imported' } }; };
  const seen = {};
  const request = pushRequest(server, 'slot', commit, seen);
  seen.afterAppend = async (chunk) => {
    const end = chunk.offset + Buffer.from(chunk.data, 'base64').length;
    if (end === packed.size && !dropped) { dropped = true; tailAttempts++; throw netErr(); }
  };
  await assert.rejects(client.send('session/s1', body, request, () => {}), (e) => e.networkFailure === true);
  assert.equal(commits, 1); // commit ran upstream exactly once...
  assert.equal(tailAttempts, 1); // ...and the tail was never resubmitted
  assert.equal(seen.probes, 1); // no checkpoint re-plan after the final chunk
  assert.equal(seen.appends.filter((o) => o === 2 * C).length, 1);
});

test('send: lost non-final ACK re-plans from the checkpoint, stored or not', async () => {
  for (const stored of [false, true]) {
    const server = fresh(), client = fresh();
    const body = { session: { id: 's1', text: 'd'.repeat(3 * C) } };
    let commits = 0, dropped = false;
    const commit = async () => { commits++; return { ok: true, result: { status: 'imported' } }; };
    const seen = {};
    const base = pushRequest(server, 'slot', commit, seen);
    const attempts = [];
    const request = async (path, value) => {
      if (modeOf(path) === 'append') attempts.push(value.offset);
      if (modeOf(path) === 'append' && value.offset === C && !dropped) {
        dropped = true;
        if (stored) await base(path, value); // server kept it, ACK was lost
        throw netErr();
      }
      return base(path, value);
    };
    const ack = await client.send('session/s1', body, request, () => {});
    assert.equal(ack.ok, true, `stored=${stored}`);
    assert.equal(commits, 1, `stored=${stored}`);
    assert.deepEqual(attempts, stored ? [0, C, 2 * C, 3 * C] : [0, C, C, 2 * C, 3 * C], `stored=${stored}`);
  }
});

test('send: a checkpoint that keeps losing confirmed bytes aborts instead of looping', async () => {
  const client = fresh(), body = bodyOf(2 * C + 1);
  let probes = 0;
  const appends = [];
  const request = async (path, value) => {
    if (modeOf(path) === 'probe') { probes++; return { ok: true, next: 0 }; } // expiry/eviction bounce
    appends.push(value.offset);
    if (value.offset === 0) return { ok: true, next: C };
    throw netErr();
  };
  await assert.rejects(client.send('session/s1', body, request, () => {}), (e) => e.networkFailure === true);
  assert.deepEqual(appends, [0, C, 0, C, 0, C, 0, C]); // bounded, then aborted
  assert.equal(probes, 4);
});

test('send: malformed probe/append responses are invalid, never false success', async () => {
  const client = fresh(), body = bodyOf(2 * C + 10), { size } = packTransfer(body);
  const cases = [
    ['probe next at EOF', async (p) => modeOf(p) === 'probe' ? { ok: true, next: size } : assert.fail('no append')],
    ['probe without ok', async (p) => modeOf(p) === 'probe' ? { next: 0 } : assert.fail('no append')],
    ['probe null reply', async () => null],
    ['append wrong next', async (p) => modeOf(p) === 'probe' ? { ok: true, next: 0 } : { ok: true, next: C + 1 }],
    ['append without ok', async (p) => modeOf(p) === 'probe' ? { ok: true, next: 0 } : { next: C }],
    ['append null reply', async (p) => modeOf(p) === 'probe' ? { ok: true, next: 0 } : null],
  ];
  for (const [name, request] of cases) {
    await assert.rejects(client.send('session/s1', body, request, () => {}), isInvalid(502), name);
  }
});

test('upload: commit result must be ok, and a replayed final chunk cannot commit twice', async () => {
  const scenarios = [
    ['commit returns ok:false', async () => ({ ok: false })],
    ['commit returns null', async () => null],
  ];
  for (const [name, commit] of scenarios) {
    const t = fresh(), packed = packTransfer(bodyOf(2 * C + 10));
    await t.upload('k', 'append', readChunk(packed, 0), commit);
    await t.upload('k', 'append', readChunk(packed, C), commit);
    await assert.rejects(t.upload('k', 'append', readChunk(packed, 2 * C), commit), isInvalid(502), name);
  }
  const t = fresh(), packed = packTransfer(bodyOf(2 * C + 10));
  let commits = 0;
  const commit = async () => { commits++; return { ok: true, result: { status: 'imported' } }; };
  await t.upload('k', 'append', readChunk(packed, 0), commit);
  await t.upload('k', 'append', readChunk(packed, C), commit);
  const done = await t.upload('k', 'append', readChunk(packed, 2 * C), commit);
  assert.equal(done.next, packed.size);
  await assert.rejects(t.upload('k', 'append', readChunk(packed, 2 * C), commit), (e) => e.statusCode === 409);
  assert.equal(commits, 1);
  // Oversized probe metadata still hits the 64 MiB ceiling.
  await assert.rejects(t.upload('k', 'probe', { size: 64 * MiB + 1, sha256: 'a'.repeat(64) }, commit),
    (e) => e.statusCode === 413);
});

function pullRequest(server, slot, body, hooks = {}) {
  return async (path, value, limit) => {
    const url = new URL(path, 'http://fixture');
    if (url.searchParams.get('chunks') === 'open') return server.offer(slot, body);
    if (url.searchParams.get('chunks') === 'read') {
      (hooks.reads ??= []).push(url.searchParams.get('offset'));
      if (hooks.beforeRead) await hooks.beforeRead(url.searchParams.get('offset'));
      return server.download(slot, url.searchParams.get('sha256'), url.searchParams.get('offset'));
    }
    throw new Error(`unexpected pull route ${path}`);
  };
}

test('receive: pulls a multi-chunk body and resumes from the confirmed offset next round', async () => {
  const server = fresh(), client = fresh();
  const body = { ok: true, session: { id: 's1', text: 'e'.repeat(2 * C + 50) } };
  const key = 'out:peer:session/s1';
  const first = { reads: [] };
  first.beforeRead = (offset) => { if (offset === String(C)) throw new Error('cut'); };
  await assert.rejects(client.receive(key, 'session/s1', pullRequest(server, key, body, first), () => {}), /cut/);
  assert.deepEqual(first.reads, ['0', String(C)]);
  const second = { reads: [] };
  const reports = [];
  const value = await client.receive(key, 'session/s1', pullRequest(server, key, body, second),
    (offset, size, resumed) => reports.push([offset, resumed]));
  assert.deepEqual(value, body);
  assert.deepEqual(second.reads, [String(C), String(2 * C)]); // first chunk kept, not resent
  assert.deepEqual(reports[0], [C, true]);
  // Server snapshot was released with the tail it just served.
  const { sha256 } = packTransfer(body);
  assert.throws(() => server.download(key, sha256, '0'), isInvalid(409));
});

test('receive: small replies pass through without any read requests', async () => {
  const client = fresh();
  let reads = 0;
  const request = async (path) => {
    if (modeOf(path) === 'read') reads++;
    return { ok: true, session: { id: 's1' } };
  };
  const value = await client.receive('k', 'session/s1', request, () => assert.fail('no report'));
  assert.equal(value.session.id, 's1');
  assert.equal(reads, 0);
});

test('receive: malformed descriptors fail fast; oversized descriptors hit the 64 MiB ceiling', async () => {
  const client = fresh();
  const sha = 'a'.repeat(64);
  const cases = [
    ['oversized', { size: 64 * MiB + 1, sha256: sha }, 413],
    ['zero size', { size: 0, sha256: sha }, 400],
    ['fractional size', { size: 1.5, sha256: sha }, 400],
    ['short sha', { size: 100, sha256: 'xyz' }, 400],
    ['uppercase sha', { size: 100, sha256: 'A'.repeat(64) }, 400],
    ['null transfer', null, 400],
    ['string transfer', 'x', 400],
  ];
  for (const [name, transfer, status] of cases) {
    let reads = 0;
    const request = async (path) => {
      if (modeOf(path) === 'read') reads++;
      return { ok: true, transfer };
    };
    await assert.rejects(client.receive('k', 'session/s1', request, () => {}), isInvalid(status), name);
    assert.equal(reads, 0, name);
  }
});

test('receive: bad open/read responses are invalid instead of looping or succeeding', async () => {
  const client = fresh(), body = bodyOf(2 * C + 10), packed = packTransfer(body);
  const descriptor = { size: packed.size, sha256: packed.sha256 };
  const badOpens = [
    ['null reply', async () => null],
    ['ok:false reply', async () => ({ ok: false })],
    ['reply without ok', async () => ({ transfer: descriptor })],
  ];
  for (const [name, request] of badOpens) {
    await assert.rejects(client.receive('k', 'session/s1', request, () => {}), isInvalid(502), name);
  }
  const badChunks = [
    ['wrong sha', { sha256: 'b'.repeat(64), size: packed.size, offset: 0, data: 'AAAA' }],
    ['wrong size', { sha256: packed.sha256, size: packed.size - 1, offset: 0, data: 'AAAA' }],
    ['wrong offset', { sha256: packed.sha256, size: packed.size, offset: C, data: 'AAAA' }],
    ['null chunk', null],
  ];
  for (const [name, chunk] of badChunks) {
    let reads = 0;
    const request = async (path) => {
      if (modeOf(path) === 'open') return { ok: true, transfer: descriptor };
      reads++;
      return { ok: true, chunk };
    };
    await assert.rejects(client.receive('k', 'session/s1', request, () => {}), isInvalid(502), name);
    assert.equal(reads, 1, name); // failed on the first chunk, no spin
  }
  const noOkRead = async (path) => modeOf(path) === 'open'
    ? { ok: true, transfer: descriptor }
    : { chunk: readChunk(packed, 0) };
  await assert.rejects(client.receive('k', 'session/s1', noOkRead, () => {}), isInvalid(502), 'read without ok');
});

test('receive: an expired server snapshot aborts the round (409), keeping confirmed bytes', async () => {
  const server = fresh(), client = fresh();
  const body = { ok: true, session: { id: 's1', text: 'f'.repeat(2 * C) } };
  const key = 'out:peer:session/s1';
  const hooks = { reads: [], beforeRead: null };
  hooks.beforeRead = (offset) => { if (offset === String(C)) server.clear(); }; // snapshot expires mid-pull
  await assert.rejects(client.receive(key, 'session/s1', pullRequest(server, key, body, hooks), () => {}), isInvalid(409));
  assert.deepEqual(hooks.reads, ['0', String(C)]); // terminated, no retry loop
  // The confirmed first chunk survives in the client store for the next round.
  const probe = await client.upload(key, 'probe', packTransfer(body), async () => ({ ok: true }));
  assert.equal(probe.next, C);
});
