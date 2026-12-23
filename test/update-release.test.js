import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  compareVersions, createSignedRelease, generateReleaseKeyPair, MAX_RELEASE_BYTES, MAX_RELEASE_FILE_BYTES,
  MAX_RELEASE_WIRE_BYTES, releaseKeyFingerprint, supportsDshVersion, verifySignedRelease,
} from '../lib/update-release.js';

const PACKAGE = {
  name: '@local/dsh-cross-sync', version: '1.2.0', private: true, type: 'module', description: 'Local test fixture',
  engines: { dsh: '^0.2.3-alpha.3' },
  exports: { '.': './index.js', './client': './client.js', './locale/*.json': './locale/*.json', './icon': './icon.svg' },
  files: ['index.js', 'client.js', 'lib/*.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md'],
  dsh: {
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-settings-general'] },
  },
};
const PATCH = "- insert:\n    - id: dsh-cross-sync\n      name: '@local/dsh-cross-sync'\n      config: {}\n";
const FILES = [
  'README.md', 'client.js', 'icon.svg', 'index.js', 'locale/en.json', 'locale/zh.json',
  'lib/models-sync.js', 'lib/paths.js', 'lib/plugins-sync.js', 'lib/session-attachments.js', 'lib/sessions-sync.js',
  'lib/skills-sync.js', 'lib/sync-engine.js', 'lib/tailscale-helper.js', 'lib/update-channel.js',
  'lib/update-install.js', 'lib/update-release.js',
];
const keys = generateReleaseKeyPair();
const verifyOptions = { publicKey: keys.publicKey, installedVersion: '1.1.1' };
const rawDigest = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-update-release-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await mkdir(path.join(dir, 'lib'));
  await mkdir(path.join(dir, 'locale'));
  await Promise.all(FILES.map(name => writeFile(path.join(dir, ...name.split('/')), name)));
  await writeFile(path.join(dir, 'cordis.patch.yml'), PATCH);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(PACKAGE));
  return { dir, release: () => createSignedRelease({ packageDir: dir, privateKey: keys.privateKey }) };
}

function resign(release) {
  const key = createPrivateKey({ key: Buffer.from(keys.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const message = Buffer.from(`dsh-cross-sync/self-update/v1\0${JSON.stringify(release.manifest)}`);
  release.signature = sign(null, message, key).toString('base64');
  return release;
}

function replaceFile(release, name, contents) {
  const bytes = Buffer.from(contents);
  const entry = release.manifest.entries.find(item => item.path === name);
  entry.sha256 = rawDigest(bytes);
  entry.size = bytes.length;
  release.payload[name] = bytes.toString('base64');
  return resign(release);
}

test('creates a deterministic signed release of the portable package, with no state or signing keys', async t => {
  const { dir, release } = await fixture(t);
  await writeFile(path.join(dir, 'lib', 'future-feature2.js'), 'export {};');
  await writeFile(path.join(dir, 'locale', 'pt-br.json'), '{}');
  await mkdir(path.join(dir, 'test'));
  await mkdir(path.join(dir, 'node_modules'));
  await mkdir(path.join(dir, 'lib', 'nested'));
  for (const name of ['.env', 'secrets.json', 'release-key.pem', 'test/helper.js', 'node_modules/malicious.js',
    'lib/nested/internal.js', 'lib/Foo.js', 'locale/FR.json', 'lib/secrets.js', 'lib/credentials.js', 'locale/settings.txt',
    'locale/package-update-signing-key.json']) {
    await writeFile(path.join(dir, ...name.split('/')), 'never send');
  }
  const signed = await release();
  assert.equal(JSON.stringify(signed), JSON.stringify(await release()));
  const wire = JSON.parse(JSON.stringify(signed));
  const reversed = Object.fromEntries(Object.entries(wire.manifest).reverse());
  reversed.entries = wire.manifest.entries.map(item => Object.fromEntries(Object.entries(item).reverse()));
  const result = verifySignedRelease({ ...wire, manifest: reversed }, verifyOptions);
  assert.deepEqual(result.manifest, wire.manifest);
  assert.deepEqual([...result.files.keys()], [...FILES, 'lib/future-feature2.js', 'locale/pt-br.json', 'cordis.patch.yml', 'package.json'].sort());
  assert.equal(result.files.get('lib/future-feature2.js').toString(), 'export {};');
  assert.equal(Object.hasOwn(signed, 'privateKey'), false);
  assert.equal(Object.hasOwn(signed, 'publicKey'), false);
  assert.equal(releaseKeyFingerprint(keys.publicKey), keys.fingerprint);
  assert.equal(keys.fingerprint, `sha256:${rawDigest(Buffer.from(keys.publicKey, 'base64'))}`);
  assert.equal(JSON.stringify(signed).includes(keys.privateKey), false);
});

test('rejects forged signer, altered signed metadata, and noncanonical signature or payload bytes', async t => {
  const { release } = await fixture(t);
  const signed = await release();
  assert.throws(() => verifySignedRelease(signed, { ...verifyOptions, publicKey: generateReleaseKeyPair().publicKey }), /pinned key/);
  assert.throws(() => verifySignedRelease(signed, { ...verifyOptions, publicKey: keys.privateKey }), /Ed25519 public key/);
  assert.throws(() => verifySignedRelease(signed, { ...verifyOptions, publicKey: generateKeyPairSync('x25519').publicKey }), /Ed25519 public key/);
  assert.throws(() => verifySignedRelease({ ...signed, manifest: { ...signed.manifest, version: '9.0.0' } }, verifyOptions), /pinned key/);
  assert.throws(() => verifySignedRelease({ ...signed, signature: `${signed.signature}\n` }, verifyOptions), /pinned key/);
  const wrongPayload = { ...signed.payload, 'index.js': Buffer.from('xxxx.xxx').toString('base64') };
  assert.throws(() => verifySignedRelease({ ...signed, payload: wrongPayload }, verifyOptions), /signed digest/);
  const indexPayload = signed.payload['index.js'];
  // index.js itself is 8 bytes, so the unused two bits of the last encoded
  // symbol must be zero; the stock base64 decoder otherwise accepts them.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  assert.match(indexPayload, /[^=]=$/);
  const alias = indexPayload.slice(0, -2) + alphabet[alphabet.indexOf(indexPayload.at(-2)) + 1] + '=';
  assert.equal(Buffer.from(alias, 'base64').toString(), 'index.js');
  assert.throws(() => verifySignedRelease({ ...signed, payload: { ...signed.payload, 'index.js': alias } }, verifyOptions), /signed digest/);
  assert.throws(() => verifySignedRelease({ ...signed, payload: { ...signed.payload, 'extra.txt': '' } }, verifyOptions), /payload entries/);
  const missing = { ...signed.payload };
  delete missing['index.js'];
  assert.throws(() => verifySignedRelease({ ...signed, payload: missing }, verifyOptions), /payload entries/);
  assert.throws(() => verifySignedRelease({ ...signed, publicKey: keys.publicKey }, verifyOptions), /envelope/);
});

test('rejects portable path aliases even when a pinned key signs the manifest', async t => {
  const { release } = await fixture(t);
  const valid = await release();
  for (const filename of [
    '../index.js', 'lib/../index.js', 'lib/./paths.js', '/lib/paths.js', 'lib//paths.js', 'lib/nested/type.js',
    'C:/lib/paths.js', 'C:lib/paths.js', String.raw`C:\lib\paths.js`, String.raw`\\host\share\paths.js`, String.raw`lib\paths.js`,
    'lib/paths.js:alternate', 'lib/paths.js.', 'lib/paths.js ', 'lib/paths~1.js', 'lib/PATHS.js', 'LOCALE/en.json',
    'lib/aux.js', 'lib/prn.js', 'lib/com9.js', 'lib/lpt1.js', 'locale/con.json', 'locale/nul.json', 'lib/com¹.js',
    'lib/caf\u00e9.js', 'lib/cafe\u0301.js', 'lib/%2e%2e.js', 'lib/paths.js\u0000', 'lib/.hidden.js', 'test/update-release.test.js',
    'lib/secret.js', 'lib/password.js', 'locale/secrets.json', 'PROFILE.md',
  ]) {
    const edited = structuredClone(valid);
    edited.manifest.entries.push({ path: filename, size: 0, sha256: rawDigest('') });
    edited.manifest.entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    edited.payload[filename] = '';
    assert.throws(() => verifySignedRelease(resign(edited), verifyOptions), /forbidden, duplicate, or unsorted release path/, filename);
  }
  const duplicate = structuredClone(valid);
  duplicate.manifest.entries.unshift(duplicate.manifest.entries[0]);
  assert.throws(() => verifySignedRelease(resign(duplicate), verifyOptions), /duplicate/);
  const reordered = structuredClone(valid);
  reordered.manifest.entries.reverse();
  assert.throws(() => verifySignedRelease(resign(reordered), verifyOptions), /unsorted/);
  const deleted = structuredClone(valid);
  deleted.manifest.entries.pop();
  assert.throws(() => verifySignedRelease(resign(deleted), verifyOptions), /required package files/);
});

test('checks the package identity, version, engines, fixed entry points, and script/dependency exclusions', async t => {
  const { dir, release } = await fixture(t);
  const signed = await release();
  for (const metadata of [
    { name: '@example/other' }, { type: 'commonjs' }, { private: false }, { version: 'v1.2.0' },
    { version: '1.2.1' }, { engines: { dsh: '^0.2.3-alpha.4' } }, { engines: { dsh: 42 } },
    { engines: { dsh: '*' } }, { engines: { dsh: '^0.2.3-alpha.3 || *' } }, { engines: { dsh: 'workspace:*' } },
    { scripts: { preinstall: 'not allowed' } }, { dependencies: {} }, { devDependencies: {} },
    { optionalDependencies: {} }, { peerDependencies: {} }, { bin: 'index.js' },
    { exports: { ...PACKAGE.exports, '.': '../other.js' } },
    { dsh: { ...PACKAGE.dsh, bundle: { patch: '../other.yml' } } },
    { dsh: { ...PACKAGE.dsh, client: { ...PACKAGE.dsh.client, inject: ['other'] } } },
    { files: [...PACKAGE.files, '*'] },
  ]) {
    const contents = JSON.stringify({ ...PACKAGE, ...metadata });
    assert.throws(() => verifySignedRelease(replaceFile(structuredClone(signed), 'package.json', contents), verifyOptions), /Invalid cross-sync release/, JSON.stringify(metadata));
  }
  for (const invalidJson of ['{', Buffer.from([0x80]), Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])]) {
    assert.throws(() => verifySignedRelease(replaceFile(structuredClone(signed), 'package.json', invalidJson), verifyOptions), /not valid UTF-8 JSON/);
  }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ ...PACKAGE, scripts: { postinstall: 'not allowed' } }));
  await assert.rejects(release, /unsupported package.json fields/);
  assert.throws(() => verifySignedRelease(replaceFile(structuredClone(signed), 'cordis.patch.yml', PATCH.replace('config: {}', 'config: { override: true }')), verifyOptions), /unexpected DSH bundle patch/);
  assert.doesNotThrow(() => verifySignedRelease(replaceFile(structuredClone(signed), 'cordis.patch.yml', PATCH.replaceAll('\n', '\r\n')), verifyOptions));
});

test('requires a strictly newer release and compares SemVer by precedence', async t => {
  const { release } = await fixture(t);
  const signed = await release();
  for (const installedVersion of ['1.2.0', '1.2.1', '1.2.0+different-build']) {
    assert.throws(() => verifySignedRelease(signed, { ...verifyOptions, installedVersion }), /not newer/);
  }
  for (const installedVersion of [undefined, 'v1.1.1', '1.1.1-01', '1.1.1\n', ' 1.1.1', '1.1', `${'1'.repeat(140)}.0.0`]) {
    assert.throws(() => verifySignedRelease(signed, { ...verifyOptions, installedVersion }), /semantic version/);
  }
  assert.doesNotThrow(() => verifySignedRelease(signed, { ...verifyOptions, installedVersion: '1.2.0-rc.9' }));
  assert.equal(compareVersions('1.2.0-alpha.9', '1.2.0-alpha.10'), -1);
  assert.equal(compareVersions('1.2.0-alpha.9', '1.2.0-alpha.a'), -1);
  assert.equal(compareVersions('1.2.0-alpha', '1.2.0-alpha.1'), -1);
  assert.equal(compareVersions('1.2.0-alpha', '1.2.0'), -1);
  assert.equal(compareVersions('1.2.0+1', '1.2.0+2'), 0);
  assert.equal(compareVersions('90071992547409930.1.0', '90071992547409931.1.0'), -1);
});

test('matches conservative DSH engine exact and caret ranges with prerelease rules', () => {
  for (const runtime of ['0.2.3-alpha.3', '0.2.3-alpha.4', '0.2.3', '0.2.9']) assert.equal(supportsDshVersion('^0.2.3-alpha.3', runtime), true, runtime);
  for (const runtime of ['0.2.3-alpha.2', '0.2.4-alpha.4', '0.3.0', '0.3.0-alpha.1', '0.2', null]) assert.equal(supportsDshVersion('^0.2.3-alpha.3', runtime), false, runtime);
  assert.equal(supportsDshVersion('^0.0.3-alpha.1', '0.0.3-alpha.2'), true);
  assert.equal(supportsDshVersion('^0.0.3-alpha.1', '0.0.4'), false);
  assert.equal(supportsDshVersion('^2.0.0', '2.1.0'), true);
  assert.equal(supportsDshVersion('^2.0.0', '2.1.0-rc.1'), false);
  assert.equal(supportsDshVersion('^2.0.0', '3.0.0'), false);
  assert.equal(supportsDshVersion('0.2.3-alpha.4', '0.2.3-alpha.4+4'), true);
  assert.equal(supportsDshVersion('0.2.3-alpha.3', '0.2.3-alpha.4'), false);
  const dual = '^0.2.3-alpha.3 || 0.3.0-alpha.1';
  for (const version of ['0.2.3-alpha.3', '0.2.8', '0.3.0-alpha.1']) assert.equal(supportsDshVersion(dual, version), true);
  for (const version of ['0.3.0-alpha.2', '0.3.0', '0.2.3-alpha.2']) assert.equal(supportsDshVersion(dual, version), false);
  for (const range of ['*', '^0.2', '~0.2.3', '>=0.2.3', '^0.2.3 || *', ' ^0.2.3', '0.2.3\n', null]) assert.equal(supportsDshVersion(range, '0.2.3'), false, range);
});

test('enforces source limits and validates all signed lengths before payload decoding', async t => {
  const { dir, release } = await fixture(t);
  const signed = await release();
  const edited = structuredClone(signed);
  edited.manifest.entries[0].size = MAX_RELEASE_FILE_BYTES + 1;
  assert.throws(() => verifySignedRelease(resign(edited), verifyOptions), /entry size/);
  const aggregate = structuredClone(signed);
  for (const entry of aggregate.manifest.entries) entry.size = MAX_RELEASE_FILE_BYTES;
  assert.throws(() => verifySignedRelease(resign(aggregate), verifyOptions), /total size/);
  assert.ok(Math.ceil(MAX_RELEASE_BYTES * 4 / 3) + 48 * 1024 < MAX_RELEASE_WIRE_BYTES);
  const empty = replaceFile(structuredClone(signed), 'README.md', '');
  assert.equal(verifySignedRelease(empty, verifyOptions).files.get('README.md').length, 0);
  await writeFile(path.join(dir, 'lib', 'future-feature.js'), Buffer.alloc(MAX_RELEASE_FILE_BYTES + 1));
  await assert.rejects(release, /size limit/);
  await unlink(path.join(dir, 'lib', 'future-feature.js'));
  for (const name of ['feature-one.js', 'feature-two.js', 'feature-three.js', 'feature-four.js']) {
    await writeFile(path.join(dir, 'lib', name), Buffer.alloc(MAX_RELEASE_FILE_BYTES));
  }
  await assert.rejects(release, /size limit/);
  for (let i = 0; i < 130; i++) await writeFile(path.join(dir, 'lib', `new-${i}.js`), '');
  await assert.rejects(release, /too many entries/);
});

test('does not package symlinks, hard links, top-level missing files, or directory aliases', async t => {
  const { dir, release } = await fixture(t);
  await link(path.join(dir, 'index.js'), path.join(dir, 'lib', 'hardlink.js'));
  await assert.rejects(release, /aliased or non-regular file/);
  await unlink(path.join(dir, 'lib', 'hardlink.js'));
  await unlink(path.join(dir, 'index.js'));
  await assert.rejects(release, { code: 'ENOENT' });
  await writeFile(path.join(dir, 'index.js'), 'index.js');
  try { await symlink(path.join(dir, 'README.md'), path.join(dir, 'lib', 'symlink.js'), 'file'); }
  catch (error) { if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows host does not permit test symlinks'); throw error; }
  await assert.rejects(release, /non-regular release entry/);
  await unlink(path.join(dir, 'lib', 'symlink.js'));
  await rm(path.join(dir, 'locale'), { recursive: true });
  await symlink(path.join(dir, 'lib'), path.join(dir, 'locale'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(release, /aliased directory/);
});
