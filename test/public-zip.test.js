import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { readPluginZip } from '../lib/public-zip.js';
import { pluginZip } from '../lib/portable-export.js';

const MAX_TOTAL = 32 * 1024 * 1024;
const BACKSLASH = String.fromCharCode(92);
const P = 'dsh-cross-sync/';

// --- Minimal writer-shaped ZIP builder for crafting invalid archives ---
// Mirrors screen-source.js#zipSource layout so only the one aspect under
// test differs; defaults produce a valid archive.
function defaultExternal(name) {
  const lower = name.toLowerCase();
  const exec = lower.endsWith('.sh') || name.endsWith('/Contents/MacOS/TailRemote');
  return (((0o100000 | (exec ? 0o755 : 0o644)) << 16) >>> 0);
}

function prepare(entry) {
  const nameBytes = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, 'utf8');
  const data = entry.data ?? Buffer.alloc(0);
  const compressed = entry.compressed ?? deflateRawSync(data, { level: 9 });
  return {
    nameBytes,
    data,
    compressed,
    crc: entry.crc ?? (crc32(data) >>> 0),
    compressedSize: entry.compressedSize ?? compressed.length,
    size: entry.size ?? data.length,
    version: entry.version ?? 20,
    madeBy: entry.madeBy ?? ((3 << 8) | 20),
    flags: entry.flags ?? 0x0800,
    method: entry.method ?? 8,
    time: entry.time ?? 0,
    date: entry.date ?? 0x0021,
    external: entry.external ?? defaultExternal(nameBytes.toString('utf8')),
    extra: entry.extra ?? Buffer.alloc(0),
    comment: entry.comment ?? Buffer.alloc(0),
    diskStart: entry.diskStart ?? 0,
    internal: entry.internal ?? 0,
    local: entry.local ?? {},
    central: entry.central ?? {},
  };
}

function buildZip(rawEntries, opts = {}) {
  const prepared = rawEntries.map(prepare);
  const localParts = [];
  const offsets = [];
  let offset = 0;
  for (const e of prepared) {
    offsets.push(offset);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(e.local.version ?? e.version, 4);
    h.writeUInt16LE(e.local.flags ?? e.flags, 6);
    h.writeUInt16LE(e.local.method ?? e.method, 8);
    h.writeUInt16LE(e.local.time ?? e.time, 10);
    h.writeUInt16LE(e.local.date ?? e.date, 12);
    h.writeUInt32LE(e.local.crc ?? e.crc, 14);
    h.writeUInt32LE(e.local.compressedSize ?? e.compressedSize, 18);
    h.writeUInt32LE(e.local.size ?? e.size, 22);
    h.writeUInt16LE(e.nameBytes.length, 26);
    h.writeUInt16LE((e.local.extra ?? e.extra).length, 28);
    localParts.push(h, e.nameBytes, e.local.extra ?? e.extra, e.compressed);
    offset += 30 + e.nameBytes.length + (e.local.extra ?? e.extra).length + e.compressed.length;
  }
  const gap = opts.gapAfterLocals ?? Buffer.alloc(0);
  const centralAt = offset + gap.length;
  const centralParts = [];
  const order = opts.centralOrder ?? prepared.map((_, i) => i);
  for (const idx of order) {
    const e = prepared[idx];
    const centralName = e.central.nameBytes ?? e.nameBytes;
    const extra = e.central.extra ?? e.extra;
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(e.central.madeBy ?? e.madeBy, 4);
    h.writeUInt16LE(e.central.version ?? e.version, 6);
    h.writeUInt16LE(e.central.flags ?? e.flags, 8);
    h.writeUInt16LE(e.central.method ?? e.method, 10);
    h.writeUInt16LE(e.central.time ?? e.time, 12);
    h.writeUInt16LE(e.central.date ?? e.date, 14);
    h.writeUInt32LE(e.central.crc ?? e.crc, 16);
    h.writeUInt32LE(e.central.compressedSize ?? e.compressedSize, 20);
    h.writeUInt32LE(e.central.size ?? e.size, 24);
    h.writeUInt16LE(centralName.length, 28);
    h.writeUInt16LE(extra.length, 30);
    h.writeUInt16LE(e.comment.length, 32);
    h.writeUInt16LE(e.central.diskStart ?? e.diskStart, 34);
    h.writeUInt16LE(e.central.internal ?? e.internal, 36);
    h.writeUInt32LE(e.central.external ?? e.external, 38);
    h.writeUInt32LE(e.central.offset ?? offsets[idx], 42);
    centralParts.push(h, centralName, extra, e.comment);
  }
  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eo = opts.end ?? {};
  const endComment = eo.comment ?? Buffer.alloc(0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(eo.disk ?? 0, 4);
  end.writeUInt16LE(eo.cdDisk ?? 0, 6);
  end.writeUInt16LE(eo.countHere ?? prepared.length, 8);
  end.writeUInt16LE(eo.count ?? prepared.length, 10);
  end.writeUInt32LE(eo.centralSize ?? centralSize, 12);
  end.writeUInt32LE(eo.centralOffset ?? centralAt, 16);
  end.writeUInt16LE(eo.commentLength ?? endComment.length, 20);
  let out = Buffer.concat([...localParts, gap, ...centralParts, end, endComment]);
  if (opts.trailing) out = Buffer.concat([out, opts.trailing]);
  if (opts.truncate) out = out.subarray(0, out.length - opts.truncate);
  return out;
}

const one = (name, data = Buffer.from('x')) => buildZip([{ name, data }]);

test('readPluginZip round-trips pluginZip output', () => {
  const files = new Map([
    ['index.js', Buffer.from('console.log(1);\n')],
    ['lib/run.sh', Buffer.from('#!/bin/sh\necho hi\n')],
    ['x/Contents/MacOS/TailRemote', Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3])],
    ['empty.txt', Buffer.alloc(0)],
    ['bin.dat', Buffer.from(Array.from({ length: 256 }, (_, i) => i))],
    ['locale/中文.json', Buffer.from('{"a":1}')],
    ['dsh-cross-sync/inner.txt', Buffer.from('inner')],
    ['big.txt', Buffer.alloc(200_000, 0x61)],
  ]);
  const out = readPluginZip(pluginZip(files));
  assert.equal(out.size, files.size);
  for (const [name, data] of files) {
    assert.ok(out.get(name)?.equals(data), `content mismatch for ${name}`);
  }
  assert.equal(out.has(P + 'index.js'), false, 'prefix must be stripped exactly once');
});

test('empty archive and Uint8Array view inputs are accepted', () => {
  assert.equal(readPluginZip(pluginZip(new Map())).size, 0);
  const zip = pluginZip(new Map([['a.txt', Buffer.from('abc')]]));
  const padded = new Uint8Array(zip.length + 7);
  padded.set(zip, 4);
  const out = readPluginZip(padded.subarray(4, 4 + zip.length));
  assert.equal(out.get('a.txt').toString(), 'abc');
});

test('builder control archive and non-level-9 deflate streams are accepted', () => {
  const control = buildZip([{ name: P + 'a.txt', data: Buffer.from('control') }]);
  assert.equal(readPluginZip(control).get('a.txt').toString(), 'control');
  const stored = buildZip([{
    name: P + 'a.txt', data: Buffer.from('stored blocks'),
    compressed: deflateRawSync(Buffer.from('stored blocks'), { level: 0 }),
  }]);
  assert.equal(readPluginZip(stored).get('a.txt').toString(), 'stored blocks');
});

test('rejects non-buffer inputs and truncated input', () => {
  for (const badInput of [null, undefined, 'zip', 42, {}, []]) {
    assert.throws(() => readPluginZip(badInput), TypeError);
  }
  assert.throws(() => readPluginZip(Buffer.alloc(10)), /too small/);
  const zip = pluginZip(new Map([['a.txt', Buffer.from('abc')]]));
  assert.throws(() => readPluginZip(zip.subarray(0, zip.length - 1)), /central directory|truncated/);
});

test('rejects trailing bytes after the archive and a gap before the central directory', () => {
  const zip = pluginZip(new Map([['a.txt', Buffer.from('abc')]]));
  assert.throws(() => readPluginZip(Buffer.concat([zip, Buffer.from([0])])), /missing end/);
  assert.throws(() => readPluginZip(Buffer.concat([zip, zip.subarray(0, 10)])), /missing end/);
  const gapped = buildZip([{ name: P + 'a.txt', data: Buffer.from('abc') }],
    { gapAfterLocals: Buffer.from([0x50, 0x4b, 0x05, 0x06]) });
  assert.throws(() => readPluginZip(gapped), /do not end where/);
});

test('rejects bad end-of-central-directory fields', () => {
  const entry = { name: P + 'a.txt', data: Buffer.from('abc') };
  assert.throws(() => readPluginZip(buildZip([entry], { end: { disk: 1 } })), /multi-disk/);
  assert.throws(() => readPluginZip(buildZip([entry], { end: { cdDisk: 1 } })), /multi-disk/);
  assert.throws(() => readPluginZip(buildZip([entry], { end: { countHere: 2 } })), /disagree/);
  assert.throws(() => readPluginZip(buildZip([entry], { end: { centralSize: 1 } })), /central directory does not end/);
  assert.throws(() => readPluginZip(buildZip([entry], { end: { centralOffset: 1 } })), /central directory does not end/);
  assert.throws(() => readPluginZip(buildZip([entry], { end: { comment: Buffer.from('hi') } })), /comment|missing end/);
  assert.throws(() => readPluginZip(buildZip([entry], { end: { commentLength: 1 } })), /comment/);
});

test('rejects bad local header fields', () => {
  const base = { name: P + 'a.txt', data: Buffer.from('abc') };
  const cases = [
    [{ flags: 0x0808 }, /bad flags/], // data-descriptor bit set
    [{ flags: 0x0000 }, /bad flags/],
    [{ local: { flags: 0 } }, /bad flags/],
    [{ method: 0 }, /not DEFLATE/],
    [{ version: 45 }, /bad version/],
    [{ local: { version: 10 } }, /bad version/],
    [{ time: 1 }, /bad timestamp/],
    [{ date: 0x22 }, /bad timestamp/],
    [{ local: { time: 7 } }, /bad timestamp/],
    [{ extra: Buffer.from([1, 0, 0, 0]) }, /extra field/],
    [{ local: { extra: Buffer.from([1, 0, 0, 0]) } }, /extra field/],
    [{ local: { crc: 0xdeadbeef } }, /disagrees/],
    [{ local: { size: 99 } }, /disagrees/],
    [{ local: { compressedSize: 99 } }, /disagrees|truncated/],
    [{ local: { compressedSize: 1 } }, /disagrees|do not end/],
  ];
  for (const [patch, pattern] of cases) {
    assert.throws(() => readPluginZip(buildZip([{ ...base, ...patch }])), pattern, JSON.stringify(patch));
  }
});

test('rejects bad central header fields', () => {
  const base = { name: P + 'a.txt', data: Buffer.from('abc') };
  const cases = [
    [{ madeBy: 0 }, /creator version/],
    [{ madeBy: (0 << 8) | 20 }, /creator version/],
    [{ central: { flags: 0 } }, /bad flags/],
    [{ central: { version: 45 } }, /bad version/],
    [{ central: { method: 0 } }, /not DEFLATE/],
    [{ central: { time: 3 } }, /bad timestamp/],
    [{ central: { crc: 1 } }, /disagrees/],
    [{ central: { size: 99 } }, /disagrees/],
    [{ central: { compressedSize: 99 } }, /disagrees/],
    [{ central: { extra: Buffer.from([1, 0, 0, 0]) } }, /attribute fields/],
    [{ comment: Buffer.from('x') }, /attribute fields/],
    [{ diskStart: 1 }, /attribute fields/],
    [{ internal: 1 }, /attribute fields/],
    [{ central: { offset: 3 } }, /wrong local header/],
    [{ central: { nameBytes: Buffer.from(P + 'b.txt') } }, /name disagrees/],
  ];
  for (const [patch, pattern] of cases) {
    assert.throws(() => readPluginZip(buildZip([{ ...base, ...patch }])), pattern, JSON.stringify(patch));
  }
});

test('rejects symlinks, directories and unexpected modes in external attributes', () => {
  const base = { name: P + 'a.txt', data: Buffer.from('abc') };
  const symlink = ((0o120777 << 16) >>> 0);
  const dir = ((0o040755 << 16) >>> 0);
  const file755 = ((0o100755 << 16) >>> 0);
  const file644 = ((0o100644 << 16) >>> 0);
  assert.throws(() => readPluginZip(buildZip([{ ...base, external: symlink }])), /external attributes/);
  assert.throws(() => readPluginZip(buildZip([{ ...base, external: dir }])), /external attributes/);
  assert.throws(() => readPluginZip(buildZip([{ ...base, external: file755 }])), /external attributes/);
  const script = { name: P + 'run.sh', data: Buffer.from('#!/bin/sh\n'), external: file644 };
  assert.throws(() => readPluginZip(buildZip([script])), /external attributes/);
  const tail = { name: P + 'x/Contents/MacOS/TailRemote', data: Buffer.from('bin'), external: file644 };
  assert.throws(() => readPluginZip(buildZip([tail])), /external attributes/);
});

test('rejects unsafe, non-canonical and unprefixed paths', () => {
  const names = [
    'a.txt', // missing prefix
    'DSH-CROSS-SYNC/a.txt', // prefix case must match the writer exactly
    P, // directory entry / empty stripped path
    'dsh-cross-sync', // no trailing slash
    P + '../evil.txt',
    P + 'a/../../evil.txt',
    '/abs.txt',
    P + '/abs.txt',
    P + 'a//b.txt',
    P + './a.txt',
    P + 'a/./b.txt',
    P + 'a.txt/',
    P + 'a' + BACKSLASH + 'b.txt',
    P + 'C:evil.txt',
    P + 'a./b.txt',
    P + 'a /b.txt',
    P + 'CON.txt',
    P + 'con',
    P + 'lpt1.txt',
    P + 'e\u0301.txt', // decomposed: not NFC
    P + 'a\u0007b.txt',
    P + 'a<b>.txt',
  ];
  for (const name of names) {
    assert.throws(() => readPluginZip(one(name)), /unsafe|prefix|empty/, JSON.stringify(name));
  }
  const invalidUtf8 = Buffer.concat([
    Buffer.from(P), Buffer.from([0xff, 0xfe]), Buffer.from('.txt')]);
  assert.throws(() => readPluginZip(one(invalidUtf8)), /UTF-8/);
});

test('rejects duplicate, case-alias and parent/child conflicting paths', () => {
  const dup = buildZip([
    { name: P + 'a.txt', data: Buffer.from('1') },
    { name: P + 'a.txt', data: Buffer.from('2') },
  ]);
  assert.throws(() => readPluginZip(dup), /sorted order/);
  const alias = buildZip([
    { name: P + 'A.txt', data: Buffer.from('1') },
    { name: P + 'a.txt', data: Buffer.from('2') },
  ]);
  assert.throws(() => readPluginZip(alias), /case-insensitive/);
  const parentChild = buildZip([
    { name: P + 'dir', data: Buffer.from('1') },
    { name: P + 'dir/x.txt', data: Buffer.from('2') },
  ]);
  assert.throws(() => readPluginZip(parentChild), /conflicts with a file/);
  const parentChildCase = buildZip([
    { name: P + 'DIR/x.txt', data: Buffer.from('2') },
    { name: P + 'dir', data: Buffer.from('1') },
  ]);
  assert.throws(() => readPluginZip(parentChildCase), /conflicts with a file/);
});

test('rejects entries out of order and a shuffled central directory', () => {
  const unsorted = buildZip([
    { name: P + 'b.txt', data: Buffer.from('2') },
    { name: P + 'a.txt', data: Buffer.from('1') },
  ]);
  assert.throws(() => readPluginZip(unsorted), /sorted order/);
  const shuffled = buildZip([
    { name: P + 'a.txt', data: Buffer.from('1') },
    { name: P + 'b.txt', data: Buffer.from('2') },
  ], { centralOrder: [1, 0] });
  assert.throws(() => readPluginZip(shuffled), /disagrees/);
});

test('rejects CRC mismatch, size lies, corrupt and trailing deflate data', () => {
  const data = Buffer.from('hello world hello world');
  assert.throws(() => readPluginZip(buildZip([{ name: P + 'a.txt', data, crc: 0x12345678 }])), /CRC/);
  assert.throws(() => readPluginZip(buildZip([{ name: P + 'a.txt', data, size: data.length + 1 }])), /inflated to/);
  assert.throws(() => readPluginZip(buildZip([{ name: P + 'a.txt', data, size: data.length - 1 }])), /invalid plugin zip/);
  const good = deflateRawSync(data, { level: 9 });
  const trailing = Buffer.concat([good, Buffer.from([0])]);
  assert.throws(() => readPluginZip(buildZip([{ name: P + 'a.txt', data, compressed: trailing }])),
    /trailing bytes after its deflate stream/);
  const corrupt = Buffer.from(good);
  corrupt[2] ^= 0xff;
  assert.throws(() => readPluginZip(buildZip([{ name: P + 'a.txt', data, compressed: corrupt }])),
    /invalid plugin zip/);
  assert.throws(() => readPluginZip(buildZip([{ name: P + 'a.txt', data, compressed: Buffer.alloc(0), compressedSize: 0, size: 0, crc: 0 }])),
    /invalid plugin zip/);
});

test('rejects Zip64-sized fields', () => {
  const zip = buildZip([{ name: P + 'a.txt', data: Buffer.from('abc'), compressedSize: 0xffffffff }]);
  assert.throws(() => readPluginZip(zip), /truncated|disagrees|cannot inflate/);
});

test('enforces entry-count, compressed-size and uncompressed-size limits', () => {
  const many = (n) => buildZip(Array.from({ length: n }, (_, i) => ({
    name: `${P}f${String(i).padStart(3, '0')}.txt`, data: Buffer.alloc(0),
  })));
  assert.equal(readPluginZip(many(800)).size, 800);
  assert.throws(() => readPluginZip(many(801)), /too many entries/);

  assert.throws(() => readPluginZip(Buffer.alloc(MAX_TOTAL + 1)), RangeError);

  const big = Buffer.alloc(MAX_TOTAL + 1);
  const oversized = buildZip([{
    name: P + 'big.bin', data: big,
    compressed: deflateRawSync(big, { level: 1 }),
  }]);
  assert.throws(() => readPluginZip(oversized), /uncompressed size exceeds/);

  // Declared size lies below a stream that inflates far beyond it.
  const bombData = Buffer.alloc(1024 * 1024);
  const bomb = buildZip([{
    name: P + 'bomb.bin', data: bombData, size: 10,
    compressed: deflateRawSync(bombData, { level: 9 }),
  }]);
  assert.throws(() => readPluginZip(bomb), /invalid plugin zip/);
});
