// Reproducible ZIP writer + guarded source collector for the screen tree.
// Pure Node, no dependencies. The same file list yields the same archive on
// every run of the same runtime: entries are sorted by name (UTF-8 bytes),
// the DOS timestamp is fixed at 1980-01-01, there are no extra fields, no
// comments, no archive comment and no host/time/credential metadata.
// Compression is DEFLATE at a fixed level via node:zlib; DEFLATE bytes may
// differ between zlib builds, so callers verify extracted file hashes (the
// CRC32 of every entry is stored either way).
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import * as zlib from 'node:zlib';

const MAX_FILES = 800;
const MAX_TOTAL = 32 * 1024 * 1024;
const FIXED_TIME = 0;
const FIXED_DATE = 0x0021; // 1980-01-01 in DOS date encoding
const VERSION = 20;
const MADE_BY = (3 << 8) | VERSION; // creator OS 3 = Unix, on every host
const FLAGS = 0x0800; // bit 11: file names are UTF-8
const METHOD_DEFLATE = 8;
const RESERVED_STEMS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
// C0/C1 controls, DEL, noncharacters and every character Windows forbids in
// a path segment. ':' and '\\' are also rejected so drive/ADS separators and
// Windows separators can never appear in a stored name.
const ILLEGAL_CHARS = /[\u0000-\u001f\u007f-\u009f\ufffe\uffff<>:"|?*\\]/;

let crcTable = null;
function crc32(buffer) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer) >>> 0;
  // Fallback for runtimes without zlib.crc32: plain IEEE CRC-32 table.
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateRelativePath(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('source path must be a non-empty string');
  }
  if (name !== name.normalize('NFC') || ILLEGAL_CHARS.test(name)) {
    throw new Error(`unsafe source path: ${JSON.stringify(name)}`);
  }
  const nameBytes = Buffer.from(name, 'utf8');
  // Round-trip rejects lone surrogates, which UTF-8 encoding would mangle.
  if (nameBytes.length === 0 || nameBytes.toString('utf8') !== name) {
    throw new Error(`unsafe source path: ${JSON.stringify(name)}`);
  }
  if (nameBytes.length > 0xffff) throw new RangeError(`source path too long: ${name.length} chars`);
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`unsafe source path: ${JSON.stringify(name)}`);
    }
    if (segment.endsWith(' ') || segment.endsWith('.')) {
      throw new Error(`unsafe source path: ${JSON.stringify(name)}`);
    }
    const dot = segment.indexOf('.');
    const stem = (dot === -1 ? segment : segment.slice(0, dot)).toUpperCase();
    if (RESERVED_STEMS.has(stem)) {
      throw new Error(`unsafe source path: ${JSON.stringify(name)}`);
    }
  }
  return { name, nameBytes, segments };
}

function checkCollisions(entries) {
  const folded = new Set();
  for (const entry of entries) {
    const key = entry.name.toLowerCase();
    if (folded.has(key)) throw new Error(`duplicate source path (case-insensitive): ${entry.name}`);
    folded.add(key);
  }
  // A file must not also be a directory of another file, case-insensitively.
  for (const entry of entries) {
    const parts = entry.name.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) {
      if (folded.has(parts.slice(0, i).join('/'))) {
        throw new Error(`source path conflicts with a file: ${entry.name}`);
      }
    }
  }
}

function validateEntries(files) {
  if (!(files instanceof Map)) throw new TypeError('files must be a Map<string, Buffer>');
  if (files.size > MAX_FILES) throw new RangeError(`too many files: ${files.size} > ${MAX_FILES}`);
  const entries = [];
  let total = 0;
  for (const [name, data] of files) {
    const entry = validateRelativePath(name);
    if (!Buffer.isBuffer(data)) throw new TypeError(`source data must be a Buffer: ${name}`);
    total += data.length;
    if (total > MAX_TOTAL) throw new RangeError(`source exceeds ${MAX_TOTAL} bytes`);
    entries.push({ ...entry, data });
  }
  checkCollisions(entries);
  entries.sort((a, b) => Buffer.compare(a.nameBytes, b.nameBytes));
  return entries;
}

function isExecutable(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.sh')) return true;
  return name === 'Contents/MacOS/TailRemote' || name.endsWith('/Contents/MacOS/TailRemote');
}

export function zipSource(files) {
  const entries = validateEntries(files);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const data = entry.data;
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const mode = isExecutable(entry.name) ? 0o755 : 0o644;
    const external = (((0o100000 | mode) << 16) >>> 0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(METHOD_DEFLATE, 8);
    local.writeUInt16LE(FIXED_TIME, 10);
    local.writeUInt16LE(FIXED_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(entry.nameBytes.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(MADE_BY, 4);
    central.writeUInt16LE(VERSION, 6);
    central.writeUInt16LE(FLAGS, 8);
    central.writeUInt16LE(METHOD_DEFLATE, 10);
    central.writeUInt16LE(FIXED_TIME, 12);
    central.writeUInt16LE(FIXED_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(entry.nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(external, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, entry.nameBytes, compressed);
    centralParts.push(central, entry.nameBytes);
    offset += local.length + entry.nameBytes.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function stripLongPathPrefix(p) {
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}
function samePath(a, b) {
  const left = stripLongPathPrefix(a);
  const right = stripLongPathPrefix(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

async function readExactly(handle, size) {
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const { bytesRead } = await handle.read(buffer, read, size - read, read);
    if (bytesRead === 0) throw new Error('short read on source file');
    read += bytesRead;
  }
  // The file must not have grown between stat and read.
  const probe = Buffer.alloc(1);
  const { bytesRead } = await handle.read(probe, 0, 1, size);
  if (bytesRead !== 0) throw new Error('source file changed while reading');
  return buffer;
}

export async function gatherSource(root, names) {
  if (typeof root !== 'string' || root.length === 0 || !path.isAbsolute(root)) {
    throw new TypeError('root must be an absolute path');
  }
  if (!Array.isArray(names)) throw new TypeError('names must be an array of relative paths');
  if (names.length > MAX_FILES) throw new RangeError(`too many files: ${names.length} > ${MAX_FILES}`);
  const validated = names.map(name => validateRelativePath(name));
  checkCollisions(validated);

  const canonicalRoot = stripLongPathPrefix(await realpath(root));
  const rootStat = await lstat(canonicalRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('root must be a real directory');
  }

  const result = new Map();
  let total = 0;
  for (const entry of validated) {
    const { name, segments } = entry;
    let current = canonicalRoot;
    for (let i = 0; i < segments.length - 1; i++) {
      current = path.join(current, segments[i]);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`unsafe source path: ${name}`);
      }
    }
    const full = path.join(canonicalRoot, ...segments);
    const lst = await lstat(full);
    if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`unsafe source path: ${name}`);
    if (lst.nlink !== 1) throw new Error(`hard-linked source path rejected: ${name}`);
    if (lst.size > MAX_TOTAL - total) throw new RangeError(`source exceeds ${MAX_TOTAL} bytes`);
    if (!samePath(await realpath(full), full)) throw new Error(`unsafe source path: ${name}`);

    const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const fst = await handle.stat();
      if (!fst.isFile() || fst.nlink !== 1 || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size !== lst.size) {
        throw new Error(`unsafe source path: ${name}`);
      }
      const data = await readExactly(handle, fst.size);
      total += data.length;
      result.set(name, data);
    } finally {
      await handle.close();
    }
  }
  return result;
}
