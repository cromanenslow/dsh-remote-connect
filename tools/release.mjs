// Local, offline release preparation. Never accepts a secret on the command
// line, requests a GitHub credential, uploads, or executes the new bundle.
import { createPrivateKey, sign } from 'node:crypto';
import { lstat, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gatherSource } from '../lib/screen-source.js';
import { createSignedRelease, releaseKeyFingerprint } from '../lib/update-release.js';
import { coreNames, correspondingSource, digest } from '../lib/portable-export.js';
import { screenAssets } from '../lib/screen-assets.js';
import { MAC_APP, validateBundle } from '../lib/public-bundle.js';
import { readPluginZip } from '../lib/public-zip.js';
import { PUBLIC_REPOSITORY, PUBLIC_KEY, SIGNED_NAME, ZIP_NAME, releaseMessage, verifyPublicZip } from '../lib/public-release.js';

const [command, folder, keyFile] = process.argv.slice(2);
if (!['sign','verify'].includes(command) || !folder || process.argv.length !== (command === 'sign' ? 5 : 4)) {
  throw Error('Usage: node tools/release.mjs sign <build-dir> <private-key-file> | verify <asset-dir>');
}
const dir = await realpath(folder);
const zip = (await gatherSource(dir, [ZIP_NAME])).get(ZIP_NAME);
let bytes;
if (command === 'sign') {
  const here = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  const entries = readPluginZip(zip);
  validateBundle(entries);
  const inputs = await gatherSource(here, [
    ...coreNames.filter(n => n !== 'lib/screen-assets.js'),
    ...Object.keys(screenAssets.source).map(n => 'screen/' + n),
  ]);
  for (const [name, data] of inputs) {
    if (!entries.get(name)?.equals(data)) throw Error(`Build does not match checkout: ${name}`);
  }
  const source = await correspondingSource(path.join(here,'screen'));
  if (!entries.get(`${MAC_APP}/Contents/Resources/Web/DSH-source.zip`)?.equals(source)) throw Error('Embedded source does not match checkout');
  const keyPath = await realpath(keyFile), stat = await lstat(keyFile);
  if ([here,dir].some(root => keyPath.startsWith(root + path.sep)) || !stat.isFile() || stat.nlink !== 1
      || stat.size > 4096 || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw Error('Use a private key outside the checkout and the build directory (mode 0600).');
  const raw = (await gatherSource(path.dirname(keyPath), [path.basename(keyPath)])).get(path.basename(keyPath));
  let key;
  try { key = JSON.parse(raw); } catch { throw Error('Invalid release key file'); }
  if (key?.publicKey !== PUBLIC_KEY) throw Error('Signing key does not match this release channel');
  const { manifest, signature } = await createSignedRelease({ packageDir: path.join(dir,'dsh-cross-sync'), privateKey:key.privateKey });
  const description = { repository:PUBLIC_REPOSITORY, version:manifest.version, archive:ZIP_NAME, size:zip.length,
    sha256:digest(zip), core:{manifest,signature} };
  const privateKey = createPrivateKey({key:Buffer.from(key.privateKey,'base64'), format:'der',type:'pkcs8'});
  bytes = Buffer.from(JSON.stringify({description, signature:sign(null, releaseMessage(description), privateKey).toString('base64')},null,2)+'\n');
} else {
  bytes = (await gatherSource(dir, [SIGNED_NAME])).get(SIGNED_NAME);
}
let version;
try { version = JSON.parse(bytes).description.version; } catch { throw Error('Invalid release descriptor'); }
const verified = verifyPublicZip({bytes, zip, version, installedVersion:'0.0.0-0'});
if (command === 'sign') await writeFile(path.join(dir, SIGNED_NAME), bytes, {flag:'wx'});
console.log(`Verified v${version} · ${verified.full.size} files · ${zip.length} bytes\nZIP SHA-256: ${digest(zip)}\nPublisher: ${releaseKeyFingerprint(PUBLIC_KEY)}`);
