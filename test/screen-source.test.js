import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { gatherSource, zipSource } from '../lib/screen-source.js';

const BACKSLASH = String.fromCharCode(92);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function parseZip(buffer) {
  assert.equal(buffer.length >= 22, true);
  const endAt = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(endAt), 0x06054b50, 'end of central directory');
  assert.equal(buffer.readUInt16LE(endAt + 20), 0, 'no archive comment');
  const count = buffer.readUInt16LE(endAt + 10);
  assert.equal(buffer.readUInt16LE(endAt + 8), count);
  const centralSize = buffer.readUInt32LE(endAt + 12);
  const centralAt = buffer.readUInt32LE(endAt + 16);
  assert.equal(centralAt + centralSize, endAt);
  const entries = [];
  let at = centralAt;
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50, 'central header');
    const nameLength = buffer.readUInt16LE(at + 28);
    const entry = {
      madeBy: buffer.readUInt16LE(at + 4),
      flags: buffer.readUInt16LE(at + 8),
      method: buffer.readUInt16LE(at + 10),
      time: buffer.readUInt16LE(at + 12),
      date: buffer.readUInt16LE(at + 14),
      crc: buffer.readUInt32LE(at + 16),
      compressedSize: buffer.readUInt32LE(at + 20),
      size: buffer.readUInt32LE(at + 24),
      extraLength: buffer.readUInt16LE(at + 30),
      commentLength: buffer.readUInt16LE(at + 32),
      external: buffer.readUInt32LE(at + 38),
      localAt: buffer.readUInt32LE(at + 42),
      name: buffer.toString('utf8', at + 46, at + 46 + nameLength),
    };
    assert.equal(buffer.readUInt16LE(at + 6), 20, 'version needed');
    assert.equal(entry.extraLength + entry.commentLength, 0);
    const local = entry.localAt;
    assert.equal(buffer.readUInt32LE(local), 0x04034b50, 'local header');
    assert.equal(buffer.readUInt16LE(local + 10), entry.time);
    assert.equal(buffer.readUInt16LE(local + 12), entry.date);
    assert.equal(buffer.readUInt32LE(local + 14), entry.crc);
    const localNameLength = buffer.readUInt16LE(local + 26);
    assert.equal(buffer.readUInt16LE(local + 28), 0, 'no local extra field');
    assert.equal(buffer.toString('utf8', local + 30, local + 30 + localNameLength), entry.name);
    const dataAt = local + 30 + localNameLength;
    entry.data = inflateRawSync(buffer.subarray(dataAt, dataAt + entry.compressedSize));
    entries.push(entry);
    at += 46 + nameLength;
  }
  assert.equal(at, endAt);
  return entries;
}

async function tempRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'screen-source-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('zipSource is deterministic, sorted, fixed-date and stores executable modes', () => {
  const files = new Map([
    ['LICENSE', Buffer.from('license text\n')],
    ['Mac/build.sh', Buffer.from('#!/bin/sh\necho hi\n')],
    ['Windows/BUILD.SH', Buffer.from('echo windows\n')],
    ['Mac/app/Contents/MacOS/TailRemote', Buffer.from([0, 1, 2, 255])],
    ['Contents/MacOS/TailRemote', Buffer.from('binary')],
    ['empty.txt', Buffer.alloc(0)],
    ['Mac/read me (v1)+final..txt', Buffer.from('spaces and dots')],
    ['中文 路径-_.txt', Buffer.from('unicode name')],
    ['big.txt', Buffer.alloc(10000, 97)],
  ]);
  const zip = zipSource(files);
  const reversed = new Map([...files].reverse());
  const zipAgain = zipSource(reversed);
  assert.deepEqual(zipAgain, zip);
  assert.equal(sha256(zipAgain), sha256(zip));

  const entries = parseZip(zip);
  assert.deepEqual(entries.map(e => e.name), [...files.keys()].sort(byBytes));
  for (const entry of entries) {
    assert.equal(entry.method, 8, 'deflate');
    assert.equal(entry.flags, 0x0800, 'UTF-8 names');
    assert.equal(entry.time, 0);
    assert.equal(entry.date, 0x0021, 'fixed 1980-01-01');
    assert.equal(entry.madeBy >> 8, 3, 'Unix creator on every host');
    assert.equal(entry.crc, crc32(files.get(entry.name)) >>> 0);
    assert.deepEqual(entry.data, files.get(entry.name));
    const executable = entry.name.toLowerCase().endsWith('.sh') || entry.name.endsWith('/Contents/MacOS/TailRemote') || entry.name === 'Contents/MacOS/TailRemote';
    assert.equal(entry.external >>> 16, executable ? 0o100755 : 0o100644, entry.name);
  }
  const big = entries.find(e => e.name === 'big.txt');
  assert.equal(big.compressedSize < big.size, true, 'deflate shrinks repeated data');
  // No wall-clock or host strings are embedded beyond the caller's file data.
  assert.equal(zip.includes(os.hostname()), false);
  assert.equal(zip.includes(Buffer.from(String(Date.now()))), false);
});

test('zipSource accepts an empty map, 500+ files and more than 24 MiB', () => {
  assert.deepEqual(parseZip(zipSource(new Map())), []);
  const many = new Map();
  for (let i = 0; i < 501; i++) many.set(`f${String(i).padStart(3, '0')}.txt`, Buffer.from(String(i)));
  assert.equal(parseZip(zipSource(many)).length, 501);
  const large = new Map([['large.bin', Buffer.alloc(25 * 1024 * 1024, 7)]]);
  const entries = parseZip(zipSource(large));
  assert.equal(entries[0].size, 25 * 1024 * 1024);
  assert.deepEqual(entries[0].data, large.get('large.bin'));
});

test('zipSource rejects unsafe paths, collisions and limit violations', () => {
  const bad = [
    '../escape.txt', '/absolute.txt', 'a/../b.txt', 'a//b.txt', './a.txt', 'a/./b.txt',
    `a${BACKSLASH}b.txt`, 'C:drive.txt', 'a:b.txt', '', 'a/', `a${String.fromCharCode(0)}b`,
    `a${String.fromCharCode(1)}b`, `${String.fromCharCode(127)}x`, 'a /b.txt', 'a./b.txt',
    'CON', 'con.txt', 'COM1', 'lpt9.md', 'aux', 'a<b.txt', 'a>b.txt', 'a"b.txt', 'a|b.txt',
    'a?b.txt', 'a*b.txt', `e${String.fromCharCode(0x301)}`, String.fromCharCode(0xd800),
  ];
  for (const name of bad) {
    assert.throws(() => zipSource(new Map([[name, Buffer.from('x')]])), /unsafe|non-empty|too long/, JSON.stringify(name));
  }
  const collisions = [
    new Map([['Mac/README.md', Buffer.from('a')], ['mac/readme.md', Buffer.from('b')]]),
    new Map([['a', Buffer.from('a')], ['a/b.txt', Buffer.from('b')]]),
    new Map([['A', Buffer.from('a')], ['a/b.txt', Buffer.from('b')]]),
  ];
  for (const files of collisions) assert.throws(() => zipSource(files), /duplicate|conflicts/);
  assert.throws(() => zipSource({}), TypeError);
  assert.throws(() => zipSource(new Map([[1, Buffer.from('x')]])), TypeError);
  assert.throws(() => zipSource(new Map([['a.txt', 'text']])), TypeError);
  const tooMany = new Map();
  for (let i = 0; i < 801; i++) tooMany.set(`f${i}.txt`, Buffer.alloc(0));
  assert.throws(() => zipSource(tooMany), RangeError);
  assert.throws(() => zipSource(new Map([['a.bin', Buffer.alloc(32 * 1024 * 1024 + 1)]])), RangeError);
});

test('gatherSource reads only listed regular files, including zero-byte files', async t => {
  const base = await tempRoot(t);
  const root = path.join(base, 'screen');
  await mkdir(path.join(root, 'Mac', 'sub'), { recursive: true });
  await writeFile(path.join(root, 'LICENSE'), 'license');
  await writeFile(path.join(root, 'Mac', 'read me (1)+x..txt'), 'odd name');
  await writeFile(path.join(root, 'Mac', 'sub', 'empty.txt'), '');
  await writeFile(path.join(root, 'unlisted.txt'), 'must not be gathered');
  const names = ['LICENSE', 'Mac/read me (1)+x..txt', 'Mac/sub/empty.txt'];
  const gathered = await gatherSource(root, names);
  assert.deepEqual([...gathered.keys()], names);
  assert.equal(gathered.get('LICENSE').toString(), 'license');
  assert.equal(gathered.get('Mac/read me (1)+x..txt').toString(), 'odd name');
  assert.equal(gathered.get('Mac/sub/empty.txt').length, 0);
  assert.equal(gathered.has('unlisted.txt'), false, 'no directory scan');
});

test('gatherSource supports 500+ files and more than 24 MiB from disk', async t => {
  const base = await tempRoot(t);
  const root = path.join(base, 'screen');
  await mkdir(root, { recursive: true });
  const names = [];
  for (let i = 0; i < 501; i++) {
    const name = `many/f${String(i).padStart(3, '0')}.txt`;
    names.push(name);
    await mkdir(path.join(root, 'many'), { recursive: true });
    await writeFile(path.join(root, name), String(i));
  }
  await writeFile(path.join(root, 'large.bin'), Buffer.alloc(25 * 1024 * 1024, 3));
  const gathered = await gatherSource(root, [...names, 'large.bin']);
  assert.equal(gathered.size, 502);
  assert.equal(gathered.get('large.bin').length, 25 * 1024 * 1024);
});

test('gatherSource rejects symlink files, symlink ancestors, hard links and non-regular files', async t => {
  const base = await tempRoot(t);
  const root = path.join(base, 'screen');
  const outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'real'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'secret.txt'), 'outside');
  await writeFile(path.join(outside, 'inner.txt'), 'inner');
  await writeFile(path.join(root, 'real', 'file.txt'), 'real');
  await assert.rejects(() => gatherSource('relative/path', ['LICENSE']), TypeError);
  await assert.rejects(() => gatherSource(root, 'LICENSE'), TypeError);
  await assert.rejects(() => gatherSource(root, ['../outside/secret.txt']), /unsafe/);
  await assert.rejects(() => gatherSource(root, [`a${BACKSLASH}b.txt`]), /unsafe/);
  await assert.rejects(() => gatherSource(root, ['missing.txt']), /ENOENT/);
  await assert.rejects(() => gatherSource(root, ['real']), /unsafe/);
  await assert.rejects(() => gatherSource(root, ['real/file.txt', 'REAL/FILE.TXT']), /duplicate/);

  let linked = false;
  try {
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    await symlink(outside, path.join(root, 'linkdir'));
    linked = true;
  } catch (error) {
    t.diagnostic(`symlink fixtures unavailable: ${error.code || error.message}`);
  }
  if (linked) {
    await assert.rejects(() => gatherSource(root, ['link.txt']), /unsafe/);
    await assert.rejects(() => gatherSource(root, ['linkdir/inner.txt']), /unsafe/);
  }
  let hardLinked = false;
  try {
    await link(path.join(root, 'real', 'file.txt'), path.join(root, 'hard.txt'));
    hardLinked = true;
  } catch (error) {
    t.diagnostic(`hardlink fixture unavailable: ${error.code || error.message}`);
  }
  if (hardLinked) await assert.rejects(() => gatherSource(root, ['hard.txt']), /hard-linked/);
  if (process.platform !== 'win32') {
    const made = spawnSync('mkfifo', [path.join(root, 'pipe')]);
    if (!made.error) await assert.rejects(() => gatherSource(root, ['pipe']), /unsafe/);
    else t.diagnostic('mkfifo unavailable, fifo check skipped');
  }
});

test('actual screen tree is gathered read-only and round-trips through zipSource', async t => {
  const screenRoot = fileURLToPath(new URL('../screen/', import.meta.url));
  try {
    if (!(await lstat(screenRoot)).isDirectory()) throw new Error('not a directory');
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('screen tree not present');
    throw error;
  }
  const names = [];
  async function walk(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) assert.fail(`symlink in screen tree: ${rel}`);
      else if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) names.push(rel);
      else assert.fail(`non-regular file in screen tree: ${rel}`);
    }
  }
  await walk(screenRoot, '');
  assert.equal(names.length >= 300, true, `expected 300+ source files, got ${names.length}`);
  for (const required of ['LICENSE', 'README.md', 'Mac/build.sh']) assert.equal(names.includes(required), true, required);
  names.sort(byBytes);
  const gathered = await gatherSource(screenRoot, names);
  assert.equal(gathered.size, names.length);
  for (const name of names) {
    assert.deepEqual(gathered.get(name), await readFile(path.join(screenRoot, name)), name);
  }
  const zip = zipSource(gathered);
  assert.deepEqual(zipSource(new Map([...gathered].reverse())), zip);
  const entries = parseZip(zip);
  assert.deepEqual(entries.map(e => e.name), names);
  for (const entry of entries) {
    assert.deepEqual(entry.data, gathered.get(entry.name), entry.name);
    const executable = entry.name.toLowerCase().endsWith('.sh') || entry.name.endsWith('/Contents/MacOS/TailRemote');
    assert.equal(entry.external >>> 16, executable ? 0o100755 : 0o100644, entry.name);
  }
});

test('an independent zip reader (python3 zipfile) opens the archive', async t => {
  if (process.platform === 'win32') return t.skip('external reader check skipped on Windows');
  const base = await tempRoot(t);
  const files = new Map([
    ['LICENSE', Buffer.from('license\n')],
    ['Mac/build.sh', Buffer.from('#!/bin/sh\necho ok\n')],
    ['empty.txt', Buffer.alloc(0)],
    ['dir/read me.txt', Buffer.from('hello world '.repeat(200))],
  ]);
  const zipPath = path.join(base, 'source.zip');
  await writeFile(zipPath, zipSource(files));
  const hashes = Object.fromEntries([...files].map(([name, data]) => [name, sha256(data)]));
  const code = [
    'import hashlib, json, sys, zipfile',
    'zpath, expected = sys.argv[1], json.loads(sys.argv[2])',
    "archive = zipfile.ZipFile(zpath)",
    'assert archive.testzip() is None',
    'assert archive.namelist() == sorted(expected)',
    'for name, digest in expected.items():',
    "    assert hashlib.sha256(archive.read(name)).hexdigest() == digest, name",
    "info = archive.getinfo('Mac/build.sh')",
    'assert (info.external_attr >> 16) == 0o100755, oct(info.external_attr >> 16)',
    "print('ok')",
  ].join('\n');
  const result = spawnSync('python3', ['-c', code, zipPath, JSON.stringify(hashes)], { encoding: 'utf8' });
  if (result.error && result.error.code === 'ENOENT') return t.skip('python3 unavailable');
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.stdout.trim(), 'ok');
});
