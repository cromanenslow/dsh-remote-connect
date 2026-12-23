import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import test from 'node:test';
import {
  newEnrollmentChallenge,
  normalizeEnrollmentRepository,
  signEnrollmentOffer,
  verifyEnrollmentOffer,
} from '../lib/plugin-enrollment.js';
import { generateReleaseKeyPair } from '../lib/update-release.js';

const key = generateReleaseKeyPair();
const otherKey = generateReleaseKeyPair();
const binding = {
  repository: 'my-org/private-repo',
  deviceId: 'publisher-device',
  receiverDeviceId: 'receiver-device',
  challenge: 'ab'.repeat(32),
};
const expected = { ...binding, publicKey: key.publicKey };
const requested = ['z-last', '@team/first', 'middle'];
const makeOffer = (overrides = {}, privateKey = key.privateKey) => signEnrollmentOffer({ ...binding, bundles: requested, ...overrides }, privateKey);

test('normalize only a GitHub slug or the exact GitHub HTTPS repository URL', () => {
  assert.equal(normalizeEnrollmentRepository('My-Org/Repo.V1-test_2'), 'my-org/repo.v1-test_2');
  assert.equal(normalizeEnrollmentRepository('https://github.com/My-Org/Repo.V1-test_2'), 'my-org/repo.v1-test_2');
  const largest = `${'a'.repeat(39)}/${'b'.repeat(100)}`;
  assert.equal(normalizeEnrollmentRepository(`https://github.com/${largest}`), largest);
  for (const invalid of [
    '', null, new URL('https://github.com/org/repo'), 'org', '-org/repo', 'org-/repo', 'or--g/repo', 'org/.', 'org/..',
    `${'a'.repeat(40)}/repo`, `org/${'b'.repeat(101)}`, 'orK/repo', ' org/repo', 'org/repo\n', 'org/repo.git',
    'http://github.com/org/repo', '//github.com/org/repo', 'https://github.com.evil.invalid/org/repo',
    'https://github.com:443/org/repo', 'https://user@github.com/org/repo', 'https://github.com@evil.invalid/org/repo',
    'https://api.github.com/org/repo', 'https://GitHub.com/org/repo', 'https://github.com/org/repo?token=hidden',
    'https://github.com/org/repo#fragment', 'https://github.com/org/repo/', 'https://github.com/org/repo.GIT',
    'https://github.com/org/%72epo', 'https://github.com//org/repo', 'https://github.com/org/.hidden/../repo',
    'https://github.com/org\\repo', 'https://github.com/org/repo/releases', 'git@github.com:org/repo',
  ]) assert.throws(() => normalizeEnrollmentRepository(invalid), /expected a GitHub owner\/repo/);
});

test('make fresh canonical 32-byte challenges', () => {
  const generated = Array.from({ length: 32 }, () => newEnrollmentChallenge());
  for (const challenge of generated) {
    assert.match(challenge, /^[0-9a-f]{64}$/);
    assert.equal(Buffer.from(challenge, 'hex').length, 32);
  }
  assert.equal(new Set(generated).size, generated.length);
});

test('sign exact fields and return a detached canonical bundle list after verification', () => {
  const offer = makeOffer();
  assert.deepEqual(Object.keys(offer), ['repository', 'deviceId', 'receiverDeviceId', 'challenge', 'bundles', 'signature']);
  assert.deepEqual(offer.bundles, ['@team/first', 'middle', 'z-last']);
  assert.deepEqual(requested, ['z-last', '@team/first', 'middle']);
  assert.match(offer.signature, /^[A-Za-z0-9+/]{86}==$/);
  const wire = JSON.parse(JSON.stringify(offer));
  const result = verifyEnrollmentOffer(wire, expected);
  assert.deepEqual(result, offer.bundles);
  result.pop();
  assert.deepEqual(wire.bundles, offer.bundles);

  const localKeys = generateKeyPairSync('ed25519');
  const empty = makeOffer({ bundles: [] }, localKeys.privateKey);
  assert.deepEqual(verifyEnrollmentOffer(empty, { ...expected, publicKey: localKeys.publicKey }), []);
});

test('reject cross-repository, cross-publisher, cross-recipient and stale-challenge offers', () => {
  const offer = makeOffer();
  const otherContext = {
    repository: 'other-org/private-repo',
    deviceId: 'other-publisher',
    receiverDeviceId: 'other-receiver',
    challenge: 'cd'.repeat(32),
  };
  for (const [field, value] of Object.entries(otherContext)) {
    assert.throws(() => verifyEnrollmentOffer(offer, { ...expected, [field]: value }), /context did not match/);
    // Even if the altered value matches the caller's context, the old signature cannot follow it.
    const tampered = { ...offer, [field]: value };
    assert.throws(() => verifyEnrollmentOffer(tampered, { ...expected, [field]: value }), /signature did not match/);
  }
});

test('reject forgery, bundle tampering and non-canonical signatures', () => {
  const offer = makeOffer();
  assert.throws(() => verifyEnrollmentOffer(makeOffer({}, otherKey.privateKey), expected), /signature did not match/);
  assert.throws(() => verifyEnrollmentOffer({ ...offer, bundles: ['middle'] }, expected), /signature did not match/);
  assert.throws(() => verifyEnrollmentOffer({ ...offer, bundles: ['@team/first', 'middle', 'y-other', 'z-last'] }, expected), /signature did not match/);
  const canonical = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  // A 64-byte signature leaves four unused bits in the final non-padding character.
  const alias = `${offer.signature.slice(0, 85)}${canonical[canonical.indexOf(offer.signature[85]) + 1]}==`;
  assert.deepEqual(Buffer.from(alias, 'base64'), Buffer.from(offer.signature, 'base64'));
  for (const invalid of [alias, offer.signature.trim().slice(0, -2), `${offer.signature}\n`, 'A'.repeat(86) + '==', 1, null]) {
    assert.throws(() => verifyEnrollmentOffer({ ...offer, signature: invalid }, expected), /signature did not match/);
  }
});

test('domain separates enrollment signatures from cross-sync release signatures', () => {
  const { signature, ...offer } = makeOffer();
  const privateKey = createPrivateKey({ key: Buffer.from(key.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const publicKey = { key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' };
  const message = JSON.stringify(offer);
  assert.equal(verify(null, Buffer.from(`DSH plugin enrollment v1\0${message}`), publicKey, Buffer.from(signature, 'base64')), true);
  const releasePayload = Buffer.from(`dsh-cross-sync/self-update/v1\0${message}`);
  assert.equal(verify(null, releasePayload, publicKey, Buffer.from(signature, 'base64')), false);
  const releaseSignature = sign(null, releasePayload, privateKey).toString('base64');
  assert.throws(() => verifyEnrollmentOffer({ ...offer, signature: releaseSignature }, expected), /signature did not match/);
});

test('enforce the existing enrollment name grammar, maximum and unique sorted wire arrays', () => {
  const limit = Array.from({ length: 64 }, (_, i) => `bundle-${String(i).padStart(2, '0')}`);
  assert.deepEqual(verifyEnrollmentOffer(makeOffer({ bundles: limit }), expected), limit);
  const largestName = 'x'.repeat(214);
  assert.deepEqual(verifyEnrollmentOffer(makeOffer({ bundles: [largestName] }), expected), [largestName]);
  const offer = makeOffer();
  for (const invalid of [
    null, {}, new Array(1), Object.assign(['bundle'], { config: 'flag' }), [...limit, 'bundle-64'], ['same', 'same'],
    [''], ['UpperCase'], ['lower\n'], ['https://example.invalid/pkg'], ['@team/no/more'], ['pkg@1.0.0'], ['../pkg'],
    ['x'.repeat(215)], [{ name: 'bundle', version: '1.0.0' }],
  ]) {
    assert.throws(() => makeOffer({ bundles: invalid }), /bundle list|bundle name/);
    assert.throws(() => verifyEnrollmentOffer({ ...offer, bundles: invalid }, expected), /bundle list|bundle name/);
  }
  assert.throws(() => verifyEnrollmentOffer({ ...offer, bundles: [...offer.bundles].reverse() }, expected), /unsorted bundle name/);
});

test('reject extra or missing fields and non-canonical context on both sides', () => {
  const offer = makeOffer();
  for (const [field, value] of Object.entries({ url: 'https://example.invalid', token: 'fake-token', settings: {}, publicKey: key.publicKey })) {
    assert.throws(() => makeOffer({ [field]: value }), /unexpected fields/);
    assert.throws(() => verifyEnrollmentOffer({ ...offer, [field]: value }, expected), /unexpected fields/);
  }
  const { receiverDeviceId, ...missing } = offer;
  assert.throws(() => verifyEnrollmentOffer(missing, expected), /unexpected fields/);
  assert.throws(() => verifyEnrollmentOffer(Object.assign(Object.create({ inherited: true }), offer), expected), /unexpected fields/);
  assert.throws(() => verifyEnrollmentOffer(Object.defineProperty({ ...offer }, 'hidden', { value: 1 }), expected), /unexpected fields/);
  assert.throws(() => verifyEnrollmentOffer({ ...offer, get deviceId() { assert.fail('must not call accessor'); } }, expected), /unexpected fields/);
  for (const [field, invalidValues] of Object.entries({
    repository: ['My-Org/Private-Repo', 'https://github.com/my-org/private-repo'],
    deviceId: ['', 'with whitespace', 'a'.repeat(129), 'publisher\n'],
    receiverDeviceId: ['', 'receivér', 'x'.repeat(129), 'receiver\n'],
    challenge: ['ab'.repeat(31), 'ab'.repeat(33), binding.challenge.toUpperCase(), 'g'.repeat(64)],
  })) {
    for (const invalid of invalidValues) {
      assert.throws(() => makeOffer({ [field]: invalid }), /canonical repository|device identity|invalid challenge/);
      assert.throws(() => verifyEnrollmentOffer({ ...offer, [field]: invalid }, expected), /canonical repository|device identity|invalid challenge/);
      assert.throws(() => verifyEnrollmentOffer(offer, { ...expected, [field]: invalid }), /canonical repository|device identity|invalid challenge/);
    }
  }
});

test('require canonical Ed25519 release key representations and the correct key type', () => {
  const offer = makeOffer();
  const differentAlgorithm = generateKeyPairSync('x25519');
  for (const invalid of [key.publicKey, `${key.privateKey}\n`, differentAlgorithm.privateKey, undefined]) {
    assert.throws(() => makeOffer({}, invalid === undefined ? null : invalid), /expected Ed25519 private key/);
  }
  for (const invalid of [key.privateKey, `${key.publicKey}\n`, differentAlgorithm.publicKey, undefined]) {
    assert.throws(() => verifyEnrollmentOffer(offer, { ...expected, publicKey: invalid }), /expected Ed25519 public key/);
  }
});
