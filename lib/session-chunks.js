import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';

export const CHUNK_BYTES = 192 * 1024;
const MAX_TRANSFER = 64 * 1024 * 1024;
const MAX_BYTES = 2 * MAX_TRANSFER;
const MAX_ENTRIES = 32;
const TTL = 2 * 60 * 60 * 1000;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
const invalid = () => fail(400, 'Invalid transfer parameters');
const tooLarge = () => fail(413, 'Transfer size limit exceeded');
const corrupt = () => fail(422, 'Transfer verification failed');

function validate(meta) {
  if (!object(meta) || !Number.isSafeInteger(meta.size) || meta.size < 1
    || typeof meta.sha256 !== 'string' || meta.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(meta.sha256)) invalid();
  if (meta.size > MAX_TRANSFER) tooLarge();
}

function lengthAt(size, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || offset % CHUNK_BYTES) invalid();
  return Math.min(CHUNK_BYTES, size - offset);
}

export function packTransfer(value) {
  if (!object(value)) invalid();
  let json;
  try { json = JSON.stringify(value); } catch { invalid(); }
  if (typeof json !== 'string' || !json.startsWith('{')) invalid();
  const size = Buffer.byteLength(json);
  if (size > MAX_TRANSFER) tooLarge();
  const buffer = Buffer.from(json);
  return { buffer, sha256: createHash('sha256').update(buffer).digest('hex'), size };
}

export function readChunk(packed, offset) {
  validate(packed);
  const { buffer, size, sha256 } = packed;
  if (!Buffer.isBuffer(buffer) || buffer.length !== size) invalid();
  const n = lengthAt(size, offset);
  return { sha256, size, offset, data: buffer.toString('base64', offset, offset + n) };
}

export function createChunkStore({ now = Date.now, ttlMs = TTL, maxBytes = MAX_BYTES, maxEntries = MAX_ENTRIES } = {}) {
  if (typeof now !== 'function' || ![ttlMs, maxBytes, maxEntries].every(n => Number.isSafeInteger(n) && n > 0)) invalid();
  maxBytes = Math.min(maxBytes, MAX_BYTES);
  maxEntries = Math.min(maxEntries, MAX_ENTRIES);
  const entries = new Map(); // Oldest successful append first; queries never pin a transfer.
  let bytes = 0, timer;

  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return;
    bytes -= entry.next;
    entries.delete(key);
  }
  function expire(time) {
    for (const [key, entry] of entries) if (time >= entry.expires) remove(key);
  }
  function schedule(time) {
    clearTimeout(timer);
    timer = undefined;
    if (!entries.size) return;
    let delay = 0x7fffffff;
    for (const entry of entries.values()) delay = Math.min(delay, entry.expires - time);
    timer = setTimeout(() => {
      const t = now();
      expire(t);
      schedule(t);
    }, Math.max(1, delay)).unref();
  }
  function clear() {
    entries.clear();
    bytes = 0;
    clearTimeout(timer);
    timer = undefined;
  }
  function checkKey(key) {
    if (typeof key !== 'string' || !key.length || key.length > 4096) invalid();
  }
  function drop(key) {
    checkKey(key);
    remove(key);
    if (!entries.size) clear();
  }
  function lookup(key, meta, time) {
    checkKey(key);
    validate(meta);
    if (meta.size > maxBytes) tooLarge();
    expire(time);
    const entry = entries.get(key);
    if (entry && entry.size === meta.size && entry.sha256 === meta.sha256) return entry;
  }
  function offset(key, meta) {
    return lookup(key, meta, now())?.next ?? 0;
  }
  function append(key, chunk) {
    const time = now();
    let entry = lookup(key, chunk, time);
    const { size, sha256, offset: start, data } = chunk;
    const n = lengthAt(size, start);
    if (start !== (entry?.next ?? 0)) fail(409, 'Unexpected chunk offset');
    // Bound untrusted input before decoding. Node's decoder alone tolerates
    // whitespace, URL-safe characters and non-zero padding bits.
    if (typeof data !== 'string' || data.length !== Math.ceil(n / 3) * 4) invalid();
    const part = Buffer.from(data, 'base64');
    if (part.length !== n || part.toString('base64') !== data) invalid();
    // Only a valid first chunk can replace another generation for this key.
    remove(key);
    const next = start + n;
    if (!entry) entry = { size, sha256, hash: createHash('sha256'), parts: [] };
    entry.hash.update(part);
    entry.parts.push(part);
    if (next === size) {
      if (!entries.size) clear();
      if (entry.hash.digest('hex') !== sha256) corrupt();
      const buffer = entry.parts.length === 1 ? part : Buffer.concat(entry.parts, size);
      entry.parts.length = 0;
      if (!isUtf8(buffer)) corrupt();
      let value;
      try { value = JSON.parse(buffer.toString('utf8')); } catch { corrupt(); }
      if (!object(value)) corrupt();
      return { next, value };
    }
    // Charge actual confirmed bytes, not the sender's declared total. Evict
    // idle keys before admitting additional bytes; never evict this prefix.
    while (entries.size >= maxEntries || bytes + next > maxBytes) remove(entries.keys().next().value);
    entry.next = next;
    entry.expires = time + ttlMs;
    entries.set(key, entry);
    bytes += next;
    schedule(time);
    return { next };
  }
  return { offset, append, clear, drop };
}
