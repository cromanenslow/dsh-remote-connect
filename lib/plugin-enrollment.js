import { createPrivateKey, createPublicKey, KeyObject, randomBytes, sign, verify } from 'node:crypto';
import { isValidPluginBundleName, MAX_PLUGIN_SELECTION } from './plugins-sync.js';

const DOMAIN = 'DSH plugin enrollment v1\0';
const GITHUB = 'https://github.com/';
const OWNER_REPO = /^([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38})\/([a-z0-9._-]{1,100})$/i;
const CONTEXT_FIELDS = ['repository', 'deviceId', 'receiverDeviceId', 'challenge'];
const OFFER_FIELDS = [...CONTEXT_FIELDS, 'bundles'];
const invalid = detail => new Error(`Invalid plugin enrollment: ${detail}`);

export function normalizeEnrollmentRepository(value) {
  if (typeof value !== 'string' || value.length > GITHUB.length + 140) {
    throw invalid('expected a GitHub owner/repo');
  }
  // Check the source as well: case normalization must not admit non-ASCII lookalikes.
  const source = value.startsWith(GITHUB) ? value.slice(GITHUB.length) : value;
  const match = OWNER_REPO.exec(source);
  if (!match || match[0] !== source || match[2] === '.' || match[2] === '..' || /\.git$/i.test(match[2])) {
    throw invalid('expected a GitHub owner/repo');
  }
  return source.toLowerCase();
}

export function newEnrollmentChallenge() {
  return randomBytes(32).toString('hex');
}

function fields(value, keys) {
  if (value === null || typeof value !== 'object') throw invalid('unexpected fields');
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== keys.length) {
    throw invalid('unexpected fields');
  }
  return Object.fromEntries(keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw invalid('unexpected fields');
    return [key, descriptor.value];
  }));
}

const validDeviceId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^a-zA-Z0-9_-]/.test(value);

function context({ repository, deviceId, receiverDeviceId, challenge }) {
  if (repository !== normalizeEnrollmentRepository(repository)) throw invalid('expected a canonical repository slug');
  if (!validDeviceId(deviceId) || !validDeviceId(receiverDeviceId)) throw invalid('invalid device identity');
  if (typeof challenge !== 'string' || challenge.length !== 64 || /[^0-9a-f]/.test(challenge)) throw invalid('invalid challenge');
  return { repository, deviceId, receiverDeviceId, challenge };
}

function bundleList(value, requireSorted) {
  if (!Array.isArray(value) || value.length > MAX_PLUGIN_SELECTION || Object.getPrototypeOf(value) !== Array.prototype
    || Reflect.ownKeys(value).length !== value.length + 1) throw invalid('invalid bundle list');
  const bundles = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    const name = item?.value;
    if (!item?.enumerable || !isValidPluginBundleName(name) || seen.has(name)
      || (requireSorted && i > 0 && bundles[i - 1] >= name)) throw invalid('invalid, duplicate, or unsorted bundle name');
    seen.add(name);
    bundles.push(name);
  }
  return requireSorted ? bundles : bundles.sort();
}

function decodeBase64(value, bytes) {
  if (typeof value !== 'string' || value.length !== Math.ceil(bytes / 3) * 4) return null;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === bytes && decoded.toString('base64') === value ? decoded : null;
}

function enrollmentKey(value, type) {
  try {
    const isPublic = type === 'public';
    const derType = isPublic ? 'spki' : 'pkcs8';
    let key = value;
    if (typeof value === 'string') {
      // Fixed-size canonical Ed25519 DER, as exported by generateReleaseKeyPair().
      const der = decodeBase64(value, isPublic ? 44 : 48);
      if (!der) throw new Error();
      const input = { key: der, format: 'der', type: derType };
      key = isPublic ? createPublicKey(input) : createPrivateKey(input);
      if (!key.export({ format: 'der', type: derType }).equals(der)) throw new Error();
    }
    if (key instanceof KeyObject && key.type === type && key.asymmetricKeyType === 'ed25519') return key;
  } catch {
    // Neither key bytes nor input fields should reach the caller's errors.
  }
  throw invalid(`expected Ed25519 ${type} key`);
}

function signable(offer) {
  return Buffer.from(DOMAIN + JSON.stringify(offer));
}

export function signEnrollmentOffer(value, privateKey) {
  const input = fields(value, OFFER_FIELDS);
  const offer = { ...context(input), bundles: bundleList(input.bundles, false) };
  const signature = sign(null, signable(offer), enrollmentKey(privateKey, 'private')).toString('base64');
  return { ...offer, signature };
}

// Expected context (including the pinned public key and fresh challenge) must come
// from the caller, never from the offer. This codec neither consumes nor stores a challenge.
export function verifyEnrollmentOffer(value, expected) {
  const pinned = fields(expected, [...CONTEXT_FIELDS, 'publicKey']);
  const expectedContext = context(pinned);
  const input = fields(value, [...OFFER_FIELDS, 'signature']);
  const actual = context(input);
  if (CONTEXT_FIELDS.some(key => actual[key] !== expectedContext[key])) throw invalid('offer context did not match');

  const offer = { ...actual, bundles: bundleList(input.bundles, true) };
  const signature = decodeBase64(input.signature, 64);
  if (!signature || !verify(null, signable(offer), enrollmentKey(pinned.publicKey, 'public'), signature)) {
    throw invalid('signature did not match the pinned key');
  }
  return offer.bundles;
}
