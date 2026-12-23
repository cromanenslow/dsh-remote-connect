import { CHUNK_BYTES, packTransfer, readChunk, createChunkStore } from './session-chunks.js';

// sessionChunks: 1 is negotiated independently of deltas and attachments.
// No files, tokens or JSON fragments are left in the state directory. A lost
// snapshot or a process restart merely restarts this transfer on the next scan.
export const CHUNK_LIMIT = 4 * Math.ceil(CHUNK_BYTES / 3) + 1024;
const MAX_TRANSFER = 64 * 1024 * 1024;
const MAX_SNAPSHOTS = 128 * 1024 * 1024;
const MAX_REPLANS = 3;
const INVALID = (statusCode = 502) => Object.assign(new Error('Invalid session transfer checkpoint'), { statusCode });
const meta = ({ size, sha256 }) => ({ size, sha256 });
const suffix = (route, mode) => `${route}${route.includes('?') ? '&' : '?'}chunks=${mode}`;
const descriptorValid = (d) => d !== null && typeof d === 'object' && !Array.isArray(d)
  && Number.isSafeInteger(d.size) && d.size >= 1
  && typeof d.sha256 === 'string' && /^[a-f0-9]{64}$/.test(d.sha256);

export function createChunkTransport(signal) {
  const incoming = createChunkStore();
  const snapshots = new Map();
  let bytes = 0;
  function release(key) {
    const saved = snapshots.get(key);
    if (!saved) return;
    clearTimeout(saved.timer);
    snapshots.delete(key);
    bytes -= saved.size;
  }
  // Revocation, disabling a scope, or shutdown can drop every retained
  // checkpoint immediately instead of waiting for a TTL. The next round
  // simply restarts from an authenticated probe.
  function clear() {
    incoming.clear();
    for (const key of snapshots.keys()) release(key);
  }
  signal.addEventListener('abort', clear, { once: true });

  function offer(key, body) {
    signal.throwIfAborted();
    const packed = packTransfer(body);
    release(key);
    if (packed.size <= CHUNK_BYTES) return body;
    while (snapshots.size && (bytes + packed.size > MAX_SNAPSHOTS || snapshots.size >= 16))
      release(snapshots.keys().next().value);
    // Unreachable while packTransfer caps one transfer at MAX_TRANSFER, but
    // the aggregate cap must never be bypassed by storing anyway.
    if (bytes + packed.size > MAX_SNAPSHOTS) throw INVALID(413);
    packed.timer = setTimeout(() => release(key), 10 * 60_000).unref();
    snapshots.set(key, packed);
    bytes += packed.size;
    return { ok: true, transfer: meta(packed) };
  }
  function download(key, sha256, offset) {
    signal.throwIfAborted();
    const saved = snapshots.get(key);
    if (!saved || saved.sha256 !== sha256) throw INVALID(409);
    if (!/^(0|[1-9][0-9]{0,7})$/.test(offset ?? '')) throw INVALID(400);
    const at = Number(offset);
    const chunk = readChunk(saved, at);
    // Release promptly once the tail is served: retaining the snapshot for
    // the full TTL only holds memory and invites a final-chunk replay. A
    // response lost after this point is recovered by re-offering next round.
    if (at + Math.min(CHUNK_BYTES, saved.size - at) === saved.size) release(key);
    else saved.timer.refresh();
    return { ok: true, chunk };
  }
  // Never import fragments. Use the existing route's original validator and
  // serialized write path exactly once, after whole-envelope verification.
  async function upload(key, mode, chunk, commit) {
    signal.throwIfAborted();
    if (mode === 'probe') return { ok: true, next: incoming.offset(key, chunk) };
    if (mode !== 'append') throw INVALID(400);
    const { next, value } = incoming.append(key, chunk);
    if (value === undefined) return { ok: true, next };
    const committed = await commit(value);
    if (!committed || typeof committed !== 'object' || committed.ok !== true) throw INVALID();
    return { ...committed, next };
  }

  // A sender never infers delivery from bytes written to its own socket.
  // After a lost ACK only a fresh, authenticated checkpoint may advance it.
  async function send(route, body, request, report) {
    const packed = packTransfer(body);
    if (packed.size <= CHUNK_BYTES) return request(route, body);
    const checkpoint = async () => {
      const reply = await request(suffix(route, 'probe'), meta(packed));
      if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.ok !== true) throw INVALID();
      const { next } = reply;
      if (!Number.isSafeInteger(next) || next < 0 || next >= packed.size || next % CHUNK_BYTES) throw INVALID();
      return next;
    };
    let offset = await checkpoint(), retry = true;
    const resumed = offset > 0;
    // Bound re-plans that make no new high-water progress. A peer/store that
    // repeatedly loses confirmed bytes (expiry, eviction, flapping ACKs)
    // must abort this round instead of bouncing the same offset forever;
    // the next round resumes from the peer's confirmed checkpoint.
    let confirmed = offset, replans = 0;
    for (;;) {
      report(offset, packed.size, resumed);
      const end = Math.min(offset + CHUNK_BYTES, packed.size);
      let ack;
      try { ack = await request(suffix(route, 'append'), readChunk(packed, offset)); }
      catch (err) {
        // If commit may already have run, re-plan from a new manifest instead
        // of resubmitting the final write after a connection failure.
        if (!err?.networkFailure || !retry || end === packed.size) throw err;
        if (++replans > MAX_REPLANS) throw err;
        retry = false;
        offset = await checkpoint();
        continue;
      }
      if (!ack || typeof ack !== 'object' || Array.isArray(ack) || ack.ok !== true || ack.next !== end) throw INVALID();
      if (end === packed.size) return ack;
      offset = end;
      retry = true;
      if (end > confirmed) { confirmed = end; replans = 0; }
    }
  }

  async function receive(key, route, request, report) {
    const reply = await request(suffix(route, 'open'));
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.ok !== true) throw INVALID();
    if (reply.transfer === undefined) { incoming.drop(key); return reply; }
    const descriptor = reply.transfer;
    if (!descriptorValid(descriptor)) throw INVALID(400);
    if (descriptor.size > MAX_TRANSFER) throw INVALID(413);
    let offset = incoming.offset(key, descriptor);
    const resumed = offset > 0;
    for (;;) {
      report(offset, descriptor.size, resumed);
      const url = `${suffix(route.split('?')[0], 'read')}&sha256=${descriptor.sha256}&offset=${offset}`;
      const readReply = await request(url, undefined, CHUNK_LIMIT);
      const chunk = readReply?.chunk;
      if (!readReply || readReply.ok !== true || !chunk || typeof chunk !== 'object' || Array.isArray(chunk)
        || chunk.sha256 !== descriptor.sha256 || chunk.size !== descriptor.size || chunk.offset !== offset) throw INVALID();
      const step = incoming.append(key, chunk);
      if (step.value !== undefined) {
        if (!step.value || step.value.ok !== true) throw INVALID();
        return step.value;
      }
      // A successful append must advance exactly one chunk; anything else
      // would spin on the same offset instead of failing this round.
      if (step.next !== Math.min(offset + CHUNK_BYTES, descriptor.size)) throw INVALID();
      offset = step.next;
    }
  }
  return { offer, download, upload, send, receive, clear };
}
