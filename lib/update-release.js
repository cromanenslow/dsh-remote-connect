import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, KeyObject, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';

export const UPDATE_PACKAGE_NAME = '@local/dsh-cross-sync';
export const MAX_RELEASE_FILE_BYTES = 512 * 1024;
export const MAX_RELEASE_BYTES = 2 * 1024 * 1024;
// The HTTP reader should enforce this before parsing the JSON envelope.
export const MAX_RELEASE_WIRE_BYTES = 3 * 1024 * 1024;
const MAX_ENTRIES = 128;
const SCHEMA = 1;
const DOMAIN = 'dsh-cross-sync/self-update/v1\0';
const ROOT_FILES = ['README.md', 'client.js', 'cordis.patch.yml', 'icon.svg', 'index.js', 'package.json'];
const REQUIRED_FILES = [
  ...ROOT_FILES, 'locale/en.json', 'locale/zh.json',
  'lib/models-sync.js', 'lib/paths.js', 'lib/plugins-sync.js', 'lib/session-attachments.js',
  'lib/sessions-sync.js', 'lib/skills-sync.js', 'lib/sync-engine.js', 'lib/tailscale-helper.js',
  'lib/update-channel.js', 'lib/update-install.js', 'lib/update-release.js',
];
const PACKAGE_EXPORTS = {
  '.': './index.js', './client': './client.js', './locale/*.json': './locale/*.json', './icon': './icon.svg',
};
const PACKAGE_FILES = ['README.md', 'client.js', 'cordis.patch.yml', 'icon.svg', 'index.js', 'lib/*.js', 'locale/*.json'];
const CLIENT_INJECT = ['@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-settings-general'];
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const LEAF = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\.(js|json)$/;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
const STATE_LEAF = /(?:^|-)(?:credential|credentials|secret|secrets|keyring|keystore|password|passwords|token|tokens|private-key|signing-key)(?:-|$)/;
const DIGITS = /^[0-9]+$/;
const SHA256 = /^[0-9a-f]{64}$/;

function invalid(detail) {
  return new Error(`Invalid cross-sync release: ${detail}`);
}

function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 128 ? VERSION.exec(value) : null;
  if (!match || match[0] !== value) throw invalid('invalid semantic version');
  const pre = match[4]?.split('.') ?? [];
  if (pre.some(part => DIGITS.test(part) && part.length > 1 && part[0] === '0')) throw invalid('invalid semantic version');
  return { core: match.slice(1, 4), pre };
}

function lexical(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function numeric(a, b) { return lexical(a.length, b.length) || lexical(a, b); }

function compareParsed(a, b) {
  for (let i = 0; i < 3; i++) {
    const diff = numeric(a.core[i], b.core[i]);
    if (diff) return diff;
  }
  if (!a.pre.length || !b.pre.length) return lexical(!a.pre.length, !b.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i], right = b.pre[i];
    if (left === right) continue;
    const leftNumeric = DIGITS.test(left), rightNumeric = DIGITS.test(right);
    return leftNumeric && rightNumeric ? numeric(left, right) : lexical(rightNumeric, leftNumeric) || lexical(left, right);
  }
  return lexical(a.pre.length, b.pre.length);
}

export function compareVersions(a, b) { return compareParsed(parseVersion(a), parseVersion(b)); }

function parseDshRange(range) {
  if (typeof range !== 'string' || range.length > 512) throw invalid('engines.dsh must be an exact or caret SemVer range');
  // Parse every branch before accepting any: an invalid alternative must
  // invalidate the whole signed range, not be hidden by a matching branch.
  return range.split(' || ').map(part => {
    const caret = part.startsWith('^');
    return { caret, base: parseVersion(caret ? part.slice(1) : part) };
  });
}

// This bundle only declares exact and caret ranges. A prerelease is eligible for a
// caret range only if the range names a prerelease on the same major/minor/patch.
export function supportsDshVersion(range, runtimeVersion) {
  try {
    const runtime = parseVersion(runtimeVersion);
    return parseDshRange(range).some(({ caret, base }) => {
      const comparison = compareParsed(runtime, base);
      if (!caret) return comparison === 0;
      if (comparison < 0 || (runtime.pre.length && (!base.pre.length || runtime.core.some((part, i) => part !== base.core[i])))) return false;
      const fixed = base.core[0] !== '0' ? 1 : base.core[1] !== '0' ? 2 : 3;
      return runtime.core.slice(0, fixed).every((part, i) => part === base.core[i]);
    });
  } catch {
    return false;
  }
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function hasKeys(value, keys) {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

function hasValues(value, expected) {
  return hasKeys(value, Object.keys(expected)) && Object.keys(expected).every(key => value[key] === expected[key]);
}

function sameStrings(value, expected) {
  return Array.isArray(value) && value.length === expected.length && expected.every(entry => value.includes(entry));
}

export function isAllowedReleasePath(value) {
  if (typeof value !== 'string' || value.length > 64) return false;
  if (ROOT_FILES.includes(value)) return true;
  const segments = value.split('/');
  if (segments.length !== 2) return false;
  const [dir, leaf] = segments;
  const match = LEAF.exec(leaf);
  return Boolean(match && match[0] === leaf && !DEVICE.test(match[1]) && !STATE_LEAF.test(match[1])
    && ((dir === 'lib' && match[2] === 'js') || (dir === 'locale' && match[2] === 'json')));
}

function parsePackage(bytes) {
  let pkg;
  try { pkg = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw invalid('package.json is not valid UTF-8 JSON'); }
  const allowed = ['name', 'version', 'private', 'type', 'description', 'engines', 'exports', 'files', 'dsh'];
  if (!isRecord(pkg) || Object.keys(pkg).some(key => !allowed.includes(key))) throw invalid('unsupported package.json fields');
  if (pkg.name !== UPDATE_PACKAGE_NAME || pkg.private !== true || pkg.type !== 'module') throw invalid('unexpected package identity or type');
  parseVersion(pkg.version);
  if (Object.hasOwn(pkg, 'description') && (typeof pkg.description !== 'string' || pkg.description.length > 1024)) throw invalid('invalid package description');
  if (!hasKeys(pkg.engines, ['dsh'])) throw invalid('package.json must declare only engines.dsh');
  parseDshRange(pkg.engines.dsh);
  if (!hasValues(pkg.exports, PACKAGE_EXPORTS) || !sameStrings(pkg.files, PACKAGE_FILES)) throw invalid('unexpected package exports or files');
  if (!hasKeys(pkg.dsh, ['bundle', 'client']) || !hasValues(pkg.dsh.bundle, { patch: './cordis.patch.yml' })
      || !hasKeys(pkg.dsh.client, ['platform', 'immediately', 'inject']) || pkg.dsh.client.platform !== 'web'
      || pkg.dsh.client.immediately !== true || !sameStrings(pkg.dsh.client.inject, CLIENT_INJECT)) {
    throw invalid('unexpected DSH bundle entry points');
  }
  return { version: pkg.version, engines: { dsh: pkg.engines.dsh } };
}

function validatePatch(bytes) {
  // No broader Loader instructions, alternate plugin names, or synced config.
  const text = bytes.toString('utf8').replaceAll('\r\n', '\n');
  if (text !== "- insert:\n    - id: dsh-cross-sync\n      name: '@local/dsh-cross-sync'\n      config: {}\n"
      && text !== "- insert:\n    - id: dsh-cross-sync\n      name: '@local/dsh-cross-sync'\n      config: {}") throw invalid('unexpected DSH bundle patch');
}

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function base64Length(bytes) { return Math.ceil(bytes / 3) * 4; }

function decodeBase64(value, expectedBytes) {
  if (typeof value !== 'string' || value.length !== base64Length(expectedBytes)) return null;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === expectedBytes && decoded.toString('base64') === value ? decoded : null;
}

function releaseKey(value, type) {
  try {
    const derType = type === 'public' ? 'spki' : 'pkcs8';
    let key = value;
    if (typeof value === 'string' && value.length <= 1024) {
      const der = Buffer.from(value, 'base64');
      if (der.toString('base64') !== value) throw new Error();
      const input = { key: der, format: 'der', type: derType };
      key = type === 'public' ? createPublicKey(input) : createPrivateKey(input);
      if (!key.export({ format: 'der', type: derType }).equals(der)) throw new Error();
    }
    if (!(key instanceof KeyObject) || key.type !== type || key.asymmetricKeyType !== 'ed25519') throw new Error();
    return key;
  } catch {
    throw invalid(`expected Ed25519 ${type} key`);
  }
}

export function releaseKeyFingerprint(publicKey) {
  return `sha256:${digest(releaseKey(publicKey, 'public').export({ format: 'der', type: 'spki' }))}`;
}

export function generateReleaseKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    fingerprint: releaseKeyFingerprint(publicKey),
  };
}

function canonicalManifest(input) {
  if (!hasKeys(input, ['schema', 'name', 'version', 'engines', 'entries']) || input.schema !== SCHEMA || input.name !== UPDATE_PACKAGE_NAME
      || !hasKeys(input.engines, ['dsh']) || !Array.isArray(input.entries) || input.entries.length > MAX_ENTRIES) throw invalid('unexpected release manifest');
  parseVersion(input.version);
  parseDshRange(input.engines.dsh);
  let previous = '', size = 0;
  const seen = new Set();
  const entries = [];
  for (const item of input.entries) {
    if (!hasKeys(item, ['path', 'size', 'sha256']) || !isAllowedReleasePath(item.path) || item.path <= previous) {
      throw invalid('forbidden, duplicate, or unsorted release path');
    }
    if (!Number.isSafeInteger(item.size) || Object.is(item.size, -0) || item.size < 0 || item.size > MAX_RELEASE_FILE_BYTES
        || typeof item.sha256 !== 'string' || item.sha256.length !== 64 || !SHA256.test(item.sha256)) throw invalid('invalid release entry size or digest');
    size += item.size;
    if (size > MAX_RELEASE_BYTES) throw invalid('release exceeds total size limit');
    previous = item.path;
    seen.add(item.path);
    entries.push({ path: item.path, size: item.size, sha256: item.sha256 });
  }
  if (!REQUIRED_FILES.every(name => seen.has(name))) throw invalid('required package files are missing');
  return { schema: SCHEMA, name: UPDATE_PACKAGE_NAME, version: input.version, engines: { dsh: input.engines.dsh }, entries };
}

function signable(manifest) { return Buffer.from(DOMAIN + JSON.stringify(manifest)); }

function sameFile(before, after) {
  return after.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function plainDirectory(target) {
  if (!(await lstat(target)).isDirectory() || await realpath(target) !== target) throw invalid('source contains an aliased directory');
}

async function readSource(root, name, max) {
  const target = path.join(root, ...name.split('/'));
  await plainDirectory(path.dirname(target));
  const before = await lstat(target);
  if (!before.isFile() || before.nlink !== 1 || await realpath(target) !== target) throw invalid('source contains an aliased or non-regular file');
  if (before.size > max) throw invalid('source exceeds file or total size limit');
  const fd = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(before, await fd.stat())) throw invalid('source changed during packaging');
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await fd.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== before.size || !sameFile(before, await fd.stat()) || !sameFile(before, await lstat(target))) throw invalid('source changed during packaging');
    await plainDirectory(path.dirname(target));
    return bytes.subarray(0, length);
  } finally {
    await fd.close();
  }
}

// Read only this bundle's distributed files. Installation, transport and pin storage
// deliberately live outside the codec. packageDir is a locally chosen source root.
export async function createSignedRelease({ packageDir, privateKey, bridge023 = false }) {
  const key = releaseKey(privateKey, 'private');
  const root = await realpath(packageDir);
  let pkgBytes = await readSource(root, 'package.json', MAX_RELEASE_FILE_BYTES);
  let pkg = parsePackage(pkgBytes);
  // The 1.7.0 verifier only understands a single exact or caret range. Narrow
  // this one bridge artifact to its original supported runtime, BEFORE signing.
  // Never relax a receiver's compatibility gate or edit signed files on install.
  if (bridge023) {
    if (pkg.version !== '1.7.1' || pkg.engines.dsh !== '^0.2.3-alpha.3 || 0.3.0-alpha.1') throw invalid('unexpected bridge source');
    const metadata = JSON.parse(pkgBytes);
    metadata.engines.dsh = '^0.2.3-alpha.3';
    pkgBytes = Buffer.from(JSON.stringify(metadata, null, 2) + '\n');
    pkg = parsePackage(pkgBytes);
  }
  const names = [...ROOT_FILES];
  for (const dir of ['lib', 'locale']) {
    const target = path.join(root, dir);
    await plainDirectory(target);
    for await (const entry of await opendir(target)) {
      const name = `${dir}/${entry.name}`;
      if (!isAllowedReleasePath(name)) continue;
      if (!entry.isFile()) throw invalid('source contains a non-regular release entry');
      names.push(name);
      if (names.length > MAX_ENTRIES) throw invalid('release contains too many entries');
    }
  }
  const selected = new Set(names);
  if (!REQUIRED_FILES.every(name => selected.has(name))) throw invalid('required package files are missing');
  const entries = [], payload = Object.create(null);
  let total = 0;
  for (const name of names.sort()) {
    const bytes = name === 'package.json' ? pkgBytes : await readSource(root, name, Math.min(MAX_RELEASE_FILE_BYTES, MAX_RELEASE_BYTES - total));
    total += bytes.length;
    if (total > MAX_RELEASE_BYTES) throw invalid('source exceeds total size limit');
    if (name === 'cordis.patch.yml') validatePatch(bytes);
    entries.push({ path: name, size: bytes.length, sha256: digest(bytes) });
    payload[name] = bytes.toString('base64');
  }
  const manifest = canonicalManifest({ schema: SCHEMA, name: UPDATE_PACKAGE_NAME, ...pkg, entries });
  return { manifest, payload, signature: sign(null, signable(manifest), key).toString('base64') };
}

// Verify before interpreting or exposing file contents. The caller needs an
// independent, locally pinned public key and the actual installed version.
export function verifySignedRelease(release, { publicKey, installedVersion }) {
  const key = releaseKey(publicKey, 'public');
  if (!hasKeys(release, ['manifest', 'payload', 'signature'])) throw invalid('unexpected release envelope');
  const manifest = canonicalManifest(release.manifest);
  const signature = decodeBase64(release.signature, 64);
  if (!signature || !verify(null, signable(manifest), key, signature)) throw invalid('signature did not match the pinned key');
  if (compareVersions(manifest.version, installedVersion) <= 0) throw invalid('version is not newer than installed');
  const { payload } = release;
  if (!hasKeys(payload, manifest.entries.map(entry => entry.path))) throw invalid('payload entries do not match the manifest');
  const files = new Map();
  for (const entry of manifest.entries) {
    const bytes = decodeBase64(payload[entry.path], entry.size);
    if (!bytes || digest(bytes) !== entry.sha256) throw invalid('payload bytes did not match the signed digest');
    files.set(entry.path, bytes);
  }
  const pkg = parsePackage(files.get('package.json'));
  if (pkg.version !== manifest.version || pkg.engines.dsh !== manifest.engines.dsh) throw invalid('package.json does not match the signed manifest');
  validatePatch(files.get('cordis.patch.yml'));
  return { manifest, files };
}
