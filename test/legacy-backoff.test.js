import assert from 'node:assert/strict';
import test from 'node:test';
import { createLegacyBackoff } from '../lib/legacy-backoff.js';

const MIN = 1024 * 1024, MINUTE = 60_000;
const HASH = 'a'.repeat(64), HASH2 = 'b'.repeat(64);
const peer = (over = {}) => ({ id: 'peer-1', deviceId: 'dev-1', url: 'http://127.0.0.1:38420', ...over });
const info = (over = {}) => ({ deviceId: 'dev-1', sessionChunks: false, sessionDelta: false, attachmentSync: true, ...over });
const item = (over = {}) => ({ id: 's1', logBytes: 2 * MIN, contentHash: HASH, eventCount: 100,
  attachments: { available: [], absent: [] }, ...over });
const act = (over = {}) => ({ kind: 'sessions', id: 's1', direction: 'push', item: item(), ...over });

function setup() {
  let t = 0;
  return { backoff: createLegacyBackoff({ now: () => t }), advance: (ms) => { t += ms; } };
}

test('first failure waits 15m, then 30m, then capped at 60m; remaining counts down', () => {
  const { backoff, advance } = setup();
  assert.equal(backoff.remaining(peer(), info(), act()), 0);
  backoff.failed(peer(), info(), act());
  assert.equal(backoff.remaining(peer(), info(), act()), 15 * MINUTE);
  advance(5 * MINUTE);
  assert.equal(backoff.remaining(peer(), info(), act()), 10 * MINUTE);
  advance(10 * MINUTE);
  assert.equal(backoff.remaining(peer(), info(), act()), 0);
  backoff.failed(peer(), info(), act());
  assert.equal(backoff.remaining(peer(), info(), act()), 30 * MINUTE);
  advance(30 * MINUTE);
  backoff.failed(peer(), info(), act());
  assert.equal(backoff.remaining(peer(), info(), act()), 60 * MINUTE);
  advance(60 * MINUTE);
  backoff.failed(peer(), info(), act());
  assert.equal(backoff.remaining(peer(), info(), act()), 60 * MINUTE);
});

test('only a confirmed >= 1 MiB session without chunks is gated', () => {
  const gated = act({ item: item({ logBytes: MIN }) });
  const { backoff } = setup();
  backoff.failed(peer(), info(), gated);
  assert.equal(backoff.remaining(peer(), info(), gated), 15 * MINUTE);

  const rejected = [
    act({ item: item({ logBytes: MIN - 1 }) }),
    act({ item: item({ logBytes: undefined }) }),
    act({ item: item({ logBytes: MIN + 0.5 }) }),
    act({ item: item({ logBytes: '2097152' }) }),
    act({ kind: 'attachments', key: HASH }), // inventories carry keys, no trusted size
    act({ kind: 'skills' }),
    act({ kind: 'models' }),
    act({ item: undefined }),
  ];
  for (const action of rejected) {
    const fresh = setup().backoff;
    fresh.failed(peer(), info(), action);
    assert.equal(fresh.remaining(peer(), info(), action), 0);
  }

  // Negotiated chunks and identity mismatch/missing never gate, and a failure
  // recorded while ineligible does not appear once the peer looks legacy again.
  const chunks = setup().backoff;
  chunks.failed(peer(), info({ sessionChunks: true }), act());
  assert.equal(chunks.remaining(peer(), info({ sessionChunks: true }), act()), 0);
  assert.equal(chunks.remaining(peer(), info(), act()), 0);

  const identity = setup().backoff;
  identity.failed(peer(), info(), act());
  assert.equal(identity.remaining(peer({ deviceId: 'dev-2' }), info(), act()), 0);
  assert.equal(identity.remaining(peer({ deviceId: undefined }), info(), act()), 0);
  assert.equal(identity.remaining(peer(), info({ deviceId: 'dev-2' }), act()), 0);
  assert.equal(identity.remaining(peer(), info({ deviceId: undefined }), act()), 0);

  // A delta-negotiated transfer with a valid target base may move far less
  // than the full log, so it is not gated; without that base it still is.
  const base = { contentHash: HASH2, eventCount: 50 };
  const delta = setup().backoff;
  delta.failed(peer(), info({ sessionDelta: true }), act({ target: base }));
  assert.equal(delta.remaining(peer(), info({ sessionDelta: true }), act({ target: base })), 0);
  delta.failed(peer(), info({ sessionDelta: true }), act({ target: base }), 8 * MIN);
  assert.equal(delta.remaining(peer(), info({ sessionDelta: true }), act({ target: base })), 15 * MINUTE);
  const largeFile = act({ kind: 'attachments', key: HASH });
  delta.failed(peer(), info(), largeFile, 2 * MIN);
  assert.equal(delta.remaining(peer(), info(), largeFile), 15 * MINUTE);
  delta.failed(peer(), info(), act({ target: base }));
  assert.equal(delta.remaining(peer(), info(), act({ target: base })), 15 * MINUTE);
});

test('content, target, attachment-state, capability or peer change releases at once', () => {
  const { backoff, advance } = setup();
  backoff.failed(peer(), info(), act());
  advance(MINUTE);
  assert.ok(backoff.remaining(peer(), info(), act()) > 0);
  assert.equal(backoff.remaining(peer(), info(), act({ item: item({ contentHash: HASH2 }) })), 0);
  assert.equal(backoff.remaining(peer(), info(), act({ item: item({ eventCount: 101 }) })), 0);
  assert.equal(backoff.remaining(peer(), info(), act({ item: item({ pinned: true }) })), 0);
  assert.equal(backoff.remaining(peer(), info(),
    act({ target: { contentHash: HASH2, eventCount: 3 } })), 0);
  assert.equal(backoff.remaining(peer(), info(),
    act({ item: item({ attachments: { available: [], absent: [HASH] } }) })), 0);
  assert.equal(backoff.remaining(peer(), info({ attachmentSync: false }), act()), 0);
  assert.equal(backoff.remaining(peer({ url: 'http://127.0.0.1:9999' }), info(), act()), 0);
  assert.equal(backoff.remaining(peer({ id: 'peer-2' }), info(), act()), 0);
  assert.equal(backoff.remaining(peer(), info(), act({ direction: 'pull' })), 0);
});

test('done clears only the matching peer/action and resets escalation; forget clears one peer', () => {
  const { backoff } = setup();
  const other = act({ id: 's2', item: item({ id: 's2', contentHash: HASH2 }) });
  backoff.failed(peer(), info(), act());
  backoff.failed(peer(), info(), act());
  backoff.failed(peer(), info(), other);
  backoff.failed(peer({ id: 'peer-2' }), info(), act());
  backoff.done(peer(), act());
  assert.equal(backoff.remaining(peer(), info(), act()), 0);
  assert.ok(backoff.remaining(peer(), info(), other) > 0);
  assert.ok(backoff.remaining(peer({ id: 'peer-2' }), info(), act()) > 0);
  backoff.failed(peer(), info(), act());
  assert.equal(backoff.remaining(peer(), info(), act()), 15 * MINUTE);
  backoff.forget('peer-1');
  assert.equal(backoff.remaining(peer(), info(), act()), 0);
  assert.equal(backoff.remaining(peer(), info(), other), 0);
  assert.ok(backoff.remaining(peer({ id: 'peer-2' }), info(), act()) > 0);
  backoff.forget('peer-2');
  assert.equal(backoff.remaining(peer({ id: 'peer-2' }), info(), act()), 0);
});

test('ineligible failures record nothing and capacity is bounded', () => {
  const { backoff } = setup();
  backoff.failed(peer(), info({ sessionChunks: true }), act());
  backoff.failed(peer(), info(), act({ item: item({ logBytes: 1 }) }));
  assert.equal(backoff.remaining(peer(), info(), act()), 0);
  for (let i = 0; i < 300; i++) {
    backoff.failed(peer(), info(), act({ id: `s${i}`, item: item({ id: `s${i}`, contentHash: HASH }) }));
  }
  const s = (i) => act({ id: `s${i}`, item: item({ id: `s${i}` }) });
  assert.equal(backoff.remaining(peer(), info(), s(0)), 0);
  assert.equal(backoff.remaining(peer(), info(), s(43)), 0);
  assert.ok(backoff.remaining(peer(), info(), s(44)) > 0);
  assert.equal(backoff.remaining(peer(), info(), s(299)), 15 * MINUTE);
});
