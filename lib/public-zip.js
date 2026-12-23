// Strict read-only unpacker for plugin archives produced by
// portable-export.js#pluginZip -> screen-source.js#zipSource.
//
// The caller must already have verified the whole archive out of band
// (Ed25519 signature, exact size, SHA-256). This module checks format
// only: it accepts nothing the writer cannot produce, and returns the
// entries in memory, keyed by path with the single leading
// "dsh-cross-sync/" prefix removed. Member lists, path contents and
// signatures are the caller's responsibility.
//
// Strictness mirrors the writer field for field: fixed DOS timestamp,
// version 20, flags 0x0800 (UTF-8 names, no descriptor), DEFLATE only,
// no extra fields/comments/disks, entries sorted by raw name bytes,
// external attributes exactly a regular file (0o644, or 0o755 for
// executables). Compressed bytes are never compared against a fresh
// compression; each entry is inflated, length- and CRC-checked.
import * as zlib from 'node:zlib';

const PREFIX = 'dsh-cross-sync/';
const MAX_ENTRIES = 800;
const MAX_TOTAL = 32 * 1024 * 1024;
const VERSION = 20;
const MADE_BY = (3 << 8) | VERSION; // creator OS 3 = Unix, as the writer emits
const FLAGS = 0x0800; // bit 11: file names are UTF-8; bit 3 (descriptor) stays 0
const METHOD_DEFLATE = 8;
const FIXED_TIME = 0;
const FIXED_DATE = 0x0021; // 1980-01-01
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const RESERVED_STEMS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
// Same segment rules as the writer: no controls, no Windows-forbidden
// characters, and no ':' or '\\' drive/ADS/separator tricks.
const ILLEGAL_CHARS = /[\u0000-\u001f\u007f-\u009f\ufffe\uffff<>:"|?*\\]/;

const bad = message => { throw new Error(`invalid plugin zip: ${message}`); };

function need(bytes, offset, length, what) {
  if (offset < 0 || length < 0 || offset + length > bytes.length) bad(`${what} is truncated`);
}

// Identical rules to screen-source.js#validateRelativePath.
function validatePath(name) {
  if (name.length === 0) bad('empty entry path');
  if (name !== name.normalize('NFC') || ILLEGAL_CHARS.test(name)) {
    bad(`unsafe entry path: ${JSON.stringify(name)}`);
  }
  for (const segment of name.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      bad(`unsafe entry path: ${JSON.stringify(name)}`);
    }
    if (segment.endsWith(' ') || segment.endsWith('.')) {
      bad(`unsafe entry path: ${JSON.stringify(name)}`);
    }
    const dot = segment.indexOf('.');
    const stem = (dot === -1 ? segment : segment.slice(0, dot)).toUpperCase();
    if (RESERVED_STEMS.has(stem)) bad(`unsafe entry path: ${JSON.stringify(name)}`);
  }
}

function decodeName(nameBytes) {
  const name = nameBytes.toString('utf8');
  // Round-trip rejects invalid/overlong UTF-8 and lone surrogates.
  if (!Buffer.from(name, 'utf8').equals(nameBytes)) bad('entry name is not valid UTF-8');
  return name;
}

// Same executable rule as the writer, applied to the full stored name.
function expectedExternal(name) {
  const lower = name.toLowerCase();
  const executable = lower.endsWith('.sh')
    || name === 'Contents/MacOS/TailRemote'
    || name.endsWith('/Contents/MacOS/TailRemote');
  return (((0o100000 | (executable ? 0o755 : 0o644)) << 16) >>> 0);
}

function inflate(entry, compressed, maxOutputLength) {
  let decoded;
  try {
    decoded = zlib.inflateRawSync(compressed, { maxOutputLength, info: true });
  } catch (error) {
    throw new Error(
      `invalid plugin zip: cannot inflate ${JSON.stringify(entry.name)}: ${error.message}`,
      { cause: error },
    );
  }
  if (decoded.engine.bytesWritten !== compressed.length) bad(`entry ${JSON.stringify(entry.name)} has trailing bytes after its deflate stream`);
  return decoded.buffer;
}

export function readPluginZip(input) {
  let bytes;
  if (Buffer.isBuffer(input)) bytes = input;
  else if (input instanceof Uint8Array) {
    bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  } else throw new TypeError('readPluginZip expects a Buffer or Uint8Array');

  if (bytes.length > MAX_TOTAL) throw new RangeError(`plugin zip exceeds ${MAX_TOTAL} bytes`);
  if (bytes.length < 22) bad('archive is too small');

  // End of central directory: exactly the last 22 bytes, nothing after it.
  const endAt = bytes.length - 22;
  if (bytes.readUInt32LE(endAt) !== END_SIG) bad('missing end of central directory at end of archive');
  if (bytes.readUInt16LE(endAt + 4) !== 0 || bytes.readUInt16LE(endAt + 6) !== 0) {
    bad('multi-disk archives are not produced by the writer');
  }
  const countHere = bytes.readUInt16LE(endAt + 8);
  const count = bytes.readUInt16LE(endAt + 10);
  if (countHere !== count) bad('entry counts in end header disagree');
  if (count > MAX_ENTRIES) throw new RangeError(`too many entries: ${count} > ${MAX_ENTRIES}`);
  const centralSize = bytes.readUInt32LE(endAt + 12);
  const centralAt = bytes.readUInt32LE(endAt + 16);
  if (bytes.readUInt16LE(endAt + 20) !== 0) bad('archive comment is not produced by the writer');
  if (centralAt + centralSize !== endAt) bad('central directory does not end at the end header');

  // Local headers, back to back from offset 0.
  const entries = [];
  const folded = new Set();
  let total = 0;
  let offset = 0;
  for (let i = 0; i < count; i++) {
    need(bytes, offset, 30, `local header ${i}`);
    if (bytes.readUInt32LE(offset) !== LOCAL_SIG) bad(`local header ${i} has a bad signature`);
    if (bytes.readUInt16LE(offset + 4) !== VERSION) bad(`local header ${i} has a bad version`);
    if (bytes.readUInt16LE(offset + 6) !== FLAGS) bad(`local header ${i} has bad flags`);
    if (bytes.readUInt16LE(offset + 8) !== METHOD_DEFLATE) bad(`local header ${i} is not DEFLATE`);
    if (bytes.readUInt16LE(offset + 10) !== FIXED_TIME || bytes.readUInt16LE(offset + 12) !== FIXED_DATE) {
      bad(`local header ${i} has a bad timestamp`);
    }
    const crc = bytes.readUInt32LE(offset + 14);
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const size = bytes.readUInt32LE(offset + 22);
    const nameLength = bytes.readUInt16LE(offset + 26);
    if (bytes.readUInt16LE(offset + 28) !== 0) bad(`local header ${i} has an extra field`);
    if (nameLength === 0) bad(`local header ${i} has an empty name`);
    const dataStart = offset + 30 + nameLength;
    const dataEnd = dataStart + compressedSize;
    need(bytes, offset, 30 + nameLength + compressedSize, `local entry ${i}`);

    const nameBytes = bytes.subarray(offset + 30, dataStart);
    const name = decodeName(nameBytes);
    validatePath(name);
    if (!name.startsWith(PREFIX)) bad(`entry ${i} is missing the ${PREFIX} prefix`);
    const stripped = name.slice(PREFIX.length);
    validatePath(stripped);

    const prev = entries[entries.length - 1];
    if (prev && Buffer.compare(prev.nameBytes, nameBytes) >= 0) {
      bad(`entries are not in sorted order at ${JSON.stringify(name)}`);
    }
    const key = name.toLowerCase();
    if (folded.has(key)) bad(`duplicate or case-insensitive entry path: ${JSON.stringify(name)}`);
    folded.add(key);

    total += size;
    if (total > MAX_TOTAL) throw new RangeError(`uncompressed size exceeds ${MAX_TOTAL} bytes`);
    entries.push({
      name, stripped, nameBytes, crc, compressedSize, size, offset, dataStart, dataEnd,
    });
    offset = dataEnd;
  }
  if (offset !== centralAt) bad('local entries do not end where the central directory begins');

  // A file must not also be a directory of another file, case-insensitively.
  for (const entry of entries) {
    const parts = entry.name.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) {
      if (folded.has(parts.slice(0, i).join('/'))) {
        bad(`entry path conflicts with a file: ${JSON.stringify(entry.name)}`);
      }
    }
  }

  // Central directory: same order, every field agreeing with the local header.
  let at = centralAt;
  for (let i = 0; i < count; i++) {
    const entry = entries[i];
    need(bytes, at, 46, `central header ${i}`);
    if (bytes.readUInt32LE(at) !== CENTRAL_SIG) bad(`central header ${i} has a bad signature`);
    if (bytes.readUInt16LE(at + 4) !== MADE_BY) bad(`central header ${i} has a bad creator version`);
    if (bytes.readUInt16LE(at + 6) !== VERSION) bad(`central header ${i} has a bad version`);
    if (bytes.readUInt16LE(at + 8) !== FLAGS) bad(`central header ${i} has bad flags`);
    if (bytes.readUInt16LE(at + 10) !== METHOD_DEFLATE) bad(`central header ${i} is not DEFLATE`);
    if (bytes.readUInt16LE(at + 12) !== FIXED_TIME || bytes.readUInt16LE(at + 14) !== FIXED_DATE) {
      bad(`central header ${i} has a bad timestamp`);
    }
    if (bytes.readUInt32LE(at + 16) !== entry.crc
      || bytes.readUInt32LE(at + 20) !== entry.compressedSize
      || bytes.readUInt32LE(at + 24) !== entry.size) {
      bad(`central header ${i} disagrees with its local header`);
    }
    if (bytes.readUInt16LE(at + 28) !== entry.nameBytes.length
      || bytes.readUInt16LE(at + 30) !== 0
      || bytes.readUInt16LE(at + 32) !== 0
      || bytes.readUInt16LE(at + 34) !== 0
      || bytes.readUInt16LE(at + 36) !== 0) {
      bad(`central header ${i} has bad name/extra/comment/disk/attribute fields`);
    }
    if (bytes.readUInt32LE(at + 38) !== expectedExternal(entry.name)) {
      bad(`central header ${i} has non-regular or unexpected external attributes`);
    }
    if (bytes.readUInt32LE(at + 42) !== entry.offset) {
      bad(`central header ${i} points at the wrong local header`);
    }
    need(bytes, at + 46, entry.nameBytes.length, `central entry ${i}`);
    if (!bytes.subarray(at + 46, at + 46 + entry.nameBytes.length).equals(entry.nameBytes)) {
      bad(`central header ${i} name disagrees with its local header`);
    }
    at += 46 + entry.nameBytes.length;
  }
  if (at !== endAt) bad('central directory size does not match its headers');

  // Inflate, with the running total as a hard cap, then CRC-check.
  const result = new Map();
  let inflatedTotal = 0;
  for (const entry of entries) {
    const compressed = bytes.subarray(entry.dataStart, entry.dataEnd);
    const remaining = MAX_TOTAL - inflatedTotal;
    const cap = Math.min(entry.size + 1, remaining + 1);
    const data = inflate(entry, compressed, cap);
    if (data.length !== entry.size) {
      bad(`entry ${JSON.stringify(entry.name)} inflated to ${data.length} bytes, header says ${entry.size}`);
    }
    if (zlib.crc32(data) !== entry.crc) bad(`entry ${JSON.stringify(entry.name)} fails its CRC`);
    inflatedTotal += data.length;
    if (inflatedTotal > MAX_TOTAL) throw new RangeError(`uncompressed size exceeds ${MAX_TOTAL} bytes`);
    result.set(entry.stripped, data);
  }
  return result;
}
