import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CHUNK_BYTES as C, packTransfer, readChunk, createChunkStore } from '../lib/session-chunks.js';

const MiB = 1024 * 1024;
const key = 'peer/session/push';
const payload = n => ({ x: 'a'.repeat(n - 8) });
const raw = buffer => ({ buffer, size: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') });
function rejects(fn, status) {
  assert.throws(fn, error => error.statusCode === status && !error.message.includes('sensitive'));
}

test('pack and read use byte offsets, split UTF-8 safely and resume after disconnect', () => {
  assert.equal(C, 192 * 1024);
  const value = { x: 'a'.repeat(C - 7) + '中文🌊' + 'b'.repeat(C) };
  const p = packTransfer(value);
  assert.deepEqual(p, raw(Buffer.from(JSON.stringify(value))));
  const s = createChunkStore();
  assert.equal(s.offset(key, p), 0);
  const first = readChunk(p, 0);
  assert.deepEqual(s.append(key, first), { next: C });
  rejects(() => s.append(key, first), 409);
  rejects(() => s.append(key, readChunk(p, C * 2)), 409);
  const reconnected = packTransfer(JSON.parse(JSON.stringify(value)));
  const start = s.offset(key, reconnected);
  assert.equal(start, C);
  assert.deepEqual(s.append(key, readChunk(reconnected, start)), { next: C * 2 });
  assert.equal(s.offset('peer/session/pull', p), 0);
  assert.deepEqual(s.append(key, readChunk(p, s.offset(key, p))), { next: p.size, value });
  assert.equal(s.offset(key, p), 0);
  rejects(() => s.append(key, readChunk(p, C * 2)), 409);
});

test('one chunk, exact multiples, and tiny tails all complete only at EOF', () => {
  const s = createChunkStore();
  for (const size of [8, C - 1, C, C + 1, C + 2, 2 * C]) {
    const value = payload(size), p = packTransfer(value);
    assert.equal(p.size, size);
    for (let i = 0; i < size; i += C) {
      const part = readChunk(p, i);
      assert.equal(part.data, p.buffer.subarray(i, i + C).toString('base64'));
      assert.deepEqual(s.append(key, part), i + C < size ? { next: i + C } : { next: size, value });
    }
    assert.equal(s.offset(key, p), 0);
  }
});

test('strict metadata, offsets and canonical base64 reject malformed data without losing progress', () => {
  const s = createChunkStore(), p = packTransfer(payload(C + 1));
  for (const bad of [null, [], NaN, 0, -1, 3.2, '2', Number.MAX_SAFE_INTEGER + 1]) {
    rejects(() => s.offset(key, { ...p, size: bad }), 400);
  }
  for (const sha256 of [null, 'a', 'A'.repeat(64), 'g'.repeat(64), p.sha256 + '\n']) {
    rejects(() => s.offset(key, { ...p, sha256 }), 400);
  }
  for (const bad of ['', null, 12, 'x'.repeat(4097)]) rejects(() => s.offset(bad, p), 400);
  for (const offset of [-C, 1, 0.2, p.size, 2 * C, NaN, '0']) {
    rejects(() => readChunk(p, offset), 400);
    rejects(() => s.append(key, { ...readChunk(p, 0), offset }), 400);
  }
  rejects(() => readChunk({ ...p, size: C }, 0), 400);
  const first = readChunk(p, 0);
  rejects(() => s.append(key, { ...first, data: first.data.slice(0, -4) }), 400);
  s.append(key, first);
  const last = readChunk(p, C);
  assert.equal(last.data, 'fQ==');
  for (const data of ['fR==', 'fQ', 'fQ  ', 'fQ__', 'fQ=\n', 'AAAA', 'A'.repeat(2 * C), null]) {
    rejects(() => s.append(key, { ...last, data }), 400);
    assert.equal(s.offset(key, p), C);
  }
  assert.equal(s.append(key, last).next, p.size);
});

test('whole digest detects corruption in a confirmed prefix; bad final value clears cache', () => {
  const s = createChunkStore(), p = packTransfer(payload(C + 10));
  const first = readChunk(p, 0);
  first.data = 'AAAA' + first.data.slice(4);
  s.append(key, first);
  rejects(() => s.append(key, readChunk(p, C)), 422);
  assert.equal(s.offset(key, p), 0);
  for (const text of ['{sensitive', 'null', '[]', '1', '"sensitive"']) {
    const bad = raw(Buffer.from(' '.repeat(C) + text));
    s.append(key, readChunk(bad, 0));
    rejects(() => s.append(key, readChunk(bad, C)), 422);
    assert.equal(s.offset(key, bad), 0);
  }
  const invalid = raw(Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]));
  rejects(() => s.append(key, readChunk(invalid, 0)), 422);
  assert.deepEqual(s.append(key, readChunk(packTransfer({}), 0)), { next: 2, value: {} });
});

test('only a valid new first block replaces another generation', () => {
  const s = createChunkStore(), p = packTransfer(payload(C + 4)), q = packTransfer({ x: 'z'.repeat(C - 4) });
  assert.equal(p.size, q.size);
  s.append(key, readChunk(p, 0));
  assert.equal(s.offset(key, { ...p, size: C + 5 }), 0);
  assert.equal(s.offset(key, q), 0);
  rejects(() => s.append(key, readChunk(q, C)), 409);
  rejects(() => s.append(key, { ...readChunk(q, 0), data: '' }), 400);
  assert.equal(s.offset(key, p), C);
  s.append(key, readChunk(q, 0));
  assert.equal(s.offset(key, p), 0);
  assert.equal(s.offset(key, q), C);
  s.drop(key);
  assert.equal(s.offset(key, q), 0);
});

test('only successful appends refresh idle expiry; clear releases every partial key', () => {
  let t = 0;
  const s = createChunkStore({ now: () => t }), p = packTransfer(payload(2 * C + 1));
  const ttl = 2 * 60 * 60 * 1000;
  for (const k of ['a', 'b']) s.append(k, readChunk(p, 0));
  t = ttl - 1;
  assert.equal(s.offset('a', p), C);
  rejects(() => s.append('a', readChunk(p, 0)), 409);
  s.append('b', readChunk(p, C));
  t++;
  assert.equal(s.offset('a', p), 0);
  assert.equal(s.offset('b', p), 2 * C);
  t += ttl - 1;
  assert.equal(s.offset('b', p), 0);
  for (const k of ['a', 'b']) s.append(k, readChunk(p, 0));
  s.clear();
  for (const k of ['a', 'b']) assert.equal(s.offset(k, p), 0);
});

test('eviction bounds bytes and key count, including while extending an older prefix', () => {
  const s = createChunkStore({ maxBytes: 3 * C, maxEntries: 3 }), p = packTransfer(payload(3 * C));
  const first = readChunk(p, 0);
  for (const k of ['a', 'b', 'c']) s.append(k, first);
  for (let i = 0; i < 100; i++) assert.equal(s.offset(String(i), p), 0);
  assert.equal(s.offset('a', p), C);
  s.append('a', readChunk(p, C));
  assert.equal(s.offset('b', p), 0);
  assert.equal(s.offset('c', p), C);
  assert.equal(s.offset('a', p), 2 * C);
  s.drop('a');
  s.append('d', first);
  s.append('e', first);
  assert.equal(s.offset('c', p), C);
  s.clear();
  const keys = createChunkStore({ maxEntries: 300 });
  for (let i = 0; i < 33; i++) keys.append(String(i), first);
  assert.equal(keys.offset('0', p), 0);
  assert.equal(keys.offset('1', p), C);
  keys.clear();
});

test('hard and configurable size limits, invalid values and serialization errors', () => {
  const p = packTransfer({ x: 1 }), s = createChunkStore();
  assert.equal(s.offset(key, { ...p, size: 64 * MiB }), 0);
  const oversized = { ...readChunk(p, 0), size: 64 * MiB + 1 };
  rejects(() => s.offset(key, oversized), 413);
  rejects(() => s.append(key, oversized), 413);
  rejects(() => createChunkStore({ maxBytes: 4 }).append(key, readChunk(p, 0)), 413);
  for (const options of [{ maxEntries: 0 }, { ttlMs: Infinity }, { maxBytes: -1 }, { now: 0 }]) {
    rejects(() => createChunkStore(options), 400);
  }
  const cyclic = {}; cyclic.sensitive = cyclic;
  for (const value of [null, 1, undefined, [], 'sensitive', { x: 1n }, cyclic, { toJSON: () => [] }]) {
    rejects(() => packTransfer(value), 400);
  }
  rejects(() => packTransfer({ x: '中'.repeat(Math.ceil(64 * MiB / 3)) }), 413);
});
