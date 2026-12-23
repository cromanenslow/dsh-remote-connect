import { createPublicKey, verify } from 'node:crypto';
import { digest } from './portable-export.js';
import { latestPublicRelease } from './public-download.js';
import { readPluginZip } from './public-zip.js';
import { validateBundle } from './public-bundle.js';
import { compareVersions, isAllowedReleasePath, verifySignedRelease } from './update-release.js';

// Root of trust for *code only*. This key is never a trusted device, an
// enrollment authority, or something acquired from the updating repository.
export const PUBLIC_REPOSITORY = 'cromanenslow/dsh-remote-connect';
export const PUBLIC_KEY = 'MCowBQYDK2VwAyEAy7Ingqy6T5ggtnSMrOh03oKi/uKYrkdNLSwQTwDaU/U=';
export const SIGNED_NAME = 'dsh-remote-signed.json';
export const ZIP_NAME = 'dsh-cross-sync.zip';
export const releaseMessage = description => Buffer.from('dsh-cross-sync/public-zip/v1\0' + JSON.stringify(description));
const invalid = () => { throw new Error('Invalid public release or signature. No update was installed.'); };
const exact = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

export function verifyDescriptor(bytes, version, publicKey = PUBLIC_KEY) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 512 * 1024) invalid();
  let envelope;
  try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { invalid(); }
  if (!exact(envelope, ['description', 'signature'])) invalid();
  const { description: d, signature } = envelope;
  if (!exact(d, ['repository', 'version', 'archive', 'size', 'sha256', 'core']) || d.repository !== PUBLIC_REPOSITORY
      || d.version !== version || typeof version !== 'string' || version.length > 64 || !/^\d+\.\d+\.\d+$/.test(version)
      || d.archive !== ZIP_NAME || !Number.isSafeInteger(d.size) || d.size < 1 || d.size > 32 * 1024 * 1024
      || typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256) || !exact(d.core, ['manifest', 'signature'])
      || d.core.manifest?.version !== version || typeof signature !== 'string' || signature.length !== 88) invalid();
  const key = createPublicKey({key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki'});
  const sig = Buffer.from(signature, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || sig.length !== 64 || sig.toString('base64') !== signature
      || !verify(null, releaseMessage(d), key, sig)) invalid();
  return d;
}

// Keep the v1 core verifier (package identity, registration, DSH range and
// anti-downgrade checks). The payload comes from the authenticated ZIP; it
// need not be transmitted twice. No code from the candidate is evaluated.
export function verifyPublicZip({ bytes, zip, version, installedVersion, publicKey = PUBLIC_KEY }) {
  const d = verifyDescriptor(bytes, version, publicKey);
  if (!Buffer.isBuffer(zip) || zip.length !== d.size || digest(zip) !== d.sha256) invalid();
  const full = readPluginZip(zip);
  const payload = Object.create(null);
  for (const [name, data] of full) if (isAllowedReleasePath(name)) payload[name] = data.toString('base64');
  const verified = verifySignedRelease({ ...d.core, payload }, { publicKey, installedVersion });
  validateBundle(full);
  return { ...verified, full };
}

export async function readPublicOffer({ installedVersion, signal, request, mayDownload }) {
  const { version, download } = await latestPublicRelease({ repository: PUBLIC_REPOSITORY, signal, request });
  if (compareVersions(version, installedVersion) <= 0) return null;
  const bytes = await download(SIGNED_NAME);
  const d = verifyDescriptor(bytes, version);
  // The outer signature already binds the version and DSH range. Avoid
  // downloading an unusable ZIP again every hour on a busy or rejected host.
  if (mayDownload && !await mayDownload(d.core.manifest)) return { deferred:true };
  signal?.throwIfAborted();
  const zip = await download(ZIP_NAME, d.size, d.size);
  signal?.throwIfAborted();
  return verifyPublicZip({ bytes, zip, version, installedVersion });
}
