import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSyncEngine } from '../lib/sync-engine.js';
import { projectKey } from '../lib/paths.js';

// Integration regression for the legacy-peer backoff: a paired peer that did
// not negotiate sessionChunks must not be re-uploaded the same >= 1 MiB log
// by every automatic round after a timeout/disconnect. The gate is keyed by
// content hash + target, lasts 15 minutes, leaves other sessions flowing and
// never blocks a manual retry. Fully mocked peer + synthetic logs only.

const MiB = 1024 * 1024;
const MIN = 60_000;
const peer = { id: 'legacy-peer', deviceId: 'legacy-dev', name: 'legacy', enabled: true, url: 'http://127.0.0.1:38420' };
const scopes = { sessions: true, skills: false, models: false, plugins: false };

async function temp(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(path.join(parent, 'dsh-legacy-recovery-test-'));
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-legacy-recovery-test-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

async function fixture(t) {
  const root = await temp(t), dir = path.join(root, 'state', 'dsh-cross-sync');
  await mkdir(dir, { recursive: true });
  const json = (file, value) => writeFile(path.join(dir, `${file}.json`), JSON.stringify(value));
  await json('config', { deviceId: 'local', serverEnabled: false, keepAwake: false, autoSyncEnabled: true, autoSyncIntervalMinutes: 1, scopes, peers: [peer] });
  await json('history', []);
  await json('secrets', { serverToken: 'fixture', peerTokens: { [peer.id]: 'fixture' } });
  // Mutable mock-peer behaviour: no sessionChunks until upgraded, big log
  // fails with timeout / disconnect until the test clears it.
  const link = { chunks: false, failBig: 'timeout' };
  const attempts = [];
  const delivered = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/hello')) {
      return Response.json({ ok: true, protocol: 1, deviceId: peer.deviceId, scopes,
        capabilities: link.chunks ? { sessionChunks: 1 } : {} });
    }
    if (u.pathname.endsWith('/manifest')) {
      return Response.json({ ok: true, device: { id: peer.deviceId }, sessions: [...delivered.values()] });
    }
    const match = u.pathname.match(/\/session\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      attempts.push(id);
      if (u.searchParams.get('chunks') === 'probe') return Response.json({ ok: true, next: 0 });
      assert.equal(u.searchParams.get('chunks'), null, 'synthetic payload packs below one chunk');
      const { session } = JSON.parse(init.body);
      assert.equal(session.id, id);
      if (id === 'big' && link.failBig) {
        if (link.failBig === 'disconnect') throw new TypeError('fetch failed');
        throw new DOMException('timeout', 'TimeoutError');
      }
      delivered.set(id, { id, contentHash: session.contentHash, eventCount: session.eventCount,
        lastEventTime: session.lastEventTime, pinned: session.pinned ?? false, archived: session.archived ?? false,
        attachments: { available: [], absent: [] } });
      return Response.json({ ok: true, result: { status: 'imported' } });
    }
    assert.fail(`unexpected mock route ${u.pathname}`);
  });
  const saved = { DSH_HOME: process.env.DSH_HOME, AGENTS_HOME: process.env.AGENTS_HOME };
  const ctx = Object.assign(new EventEmitter(), { get: () => undefined });
  let engine;
  try {
    process.env.DSH_HOME = root;
    process.env.AGENTS_HOME = path.join(root, 'agents');
    engine = createSyncEngine(ctx, { tunnelStatus: async () => ({ source: 'fixture', connected: true, state: 'Running' }),
      tunnelPresent: () => true, changeDelayMs: 10 });
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  }
  t.after(() => engine.dispose());
  await engine.start();
  const state = () => engine.getState({ trackModels: false });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await wait(0);
    for (let i = 0; i < 400; i++) {
      const current = await state();
      if (!current.syncing.active) return current;
      await wait(5);
    }
    assert.fail('automatic round did not finish');
  };
  async function writeSession(id, { pad = 16, time = 10 } = {}) {
    const sessionDir = path.join(root, 'sessions', projectKey(root), id);
    await mkdir(sessionDir, { recursive: true });
    const header = { type: 'session', version: 4, id, cwd: root, createdAt: 1 };
    const file = path.join(sessionDir, 'session.v4.jsonl');
    await writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify({ type: 'turn/start', time, data: { text: 'x'.repeat(pad) } })}\n`);
    return file;
  }
  const attemptsFor = (id) => attempts.filter(x => x === id).length;
  const latest = async () => (await state()).history.find(r => r.peerId === peer.id && !r.dryRun && !r.changedOnly);
  return { root, engine, link, attempts, delivered, attemptsFor, latest, tick, writeSession };
}

const deferredText = (record) => `${record?.error ?? ''} ${(record?.notes ?? []).join(' ')}`;

async function gatedScenario(t, mode) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  f.link.failBig = mode;
  const bigFile = await f.writeSession('big', { pad: 1100 * 1024, time: 100 });
  assert.ok((await stat(bigFile)).size > MiB, 'synthetic big log exceeds 1 MiB');
  await f.writeSession('small', { pad: 8, time: 90 });

  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1, 'first automatic round uploads the big log once');
  assert.equal(f.attemptsFor('small'), 1, 'small session in the same round is delivered');
  let record = await f.latest();
  assert.equal(record.ok, false);
  assert.ok((record.pending ?? 0) > 0);

  await f.writeSession('small2', { pad: 8, time: 110 });
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1, 'same hash + same target is not re-uploaded within 15 minutes');
  assert.equal(f.attemptsFor('small2'), 1, 'other small sessions keep pushing while the big log is gated');
  record = await f.latest();
  assert.equal(record.ok, false, 'gated round does not claim success');
  assert.ok((record.pending ?? 0) > 0, 'gated round reports the big log as pending');
  assert.match(deferredText(record), /退避|稍后|延迟|backoff|下一轮/i, 'gated round explains the deferral');

  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1, 'still gated on the third automatic round');

  const before = f.attemptsFor('big');
  const manual = await f.engine.syncPeer(peer.id);
  assert.equal(f.attemptsFor('big'), before + 1, 'manual retry still initiates the upload');
  assert.equal(manual.ok, false);
  assert.ok((manual.pending ?? 0) > 0);

  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), before + 1, 'automatic rounds stay gated after the manual retry');
}

test('legacy peer: big-log timeout gates automatic re-upload; manual retry still initiates', async t => {
  await gatedScenario(t, 'timeout');
});

test('legacy peer: big-log disconnect gates automatic re-upload; manual retry still initiates', async t => {
  await gatedScenario(t, 'disconnect');
});

test('legacy peer: changing the big log content releases the gate at once', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  const bigFile = await f.writeSession('big', { pad: 1100 * 1024, time: 100 });
  await f.writeSession('small', { pad: 8, time: 90 });
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1);
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1, 'unchanged big log stays gated');

  await appendFile(bigFile, `${JSON.stringify({ type: 'turn/end', time: 200, data: { text: 'changed' } })}\n`);
  f.link.failBig = null;
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 2, 'new content is uploaded immediately, inside the window');
  assert.equal(f.delivered.get('big')?.eventCount, 2);
  const record = await f.latest();
  assert.equal(record.ok, true);
  assert.equal(record.pushed.sessions, 1);
});

test('legacy peer: negotiating sessionChunks releases the gate at once', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  await f.writeSession('big', { pad: 1100 * 1024, time: 100 });
  await f.writeSession('small', { pad: 8, time: 90 });
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1);
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1, 'unchanged big log stays gated without sessionChunks');

  f.link.chunks = true;
  f.link.failBig = null;
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 2, 'capability upgrade is uploaded immediately, inside the window');
  assert.ok(f.delivered.has('big'));
  assert.equal((await f.latest()).ok, true);
});

test('legacy peer: the automatic gate expires after 15 minutes', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.timers.setTime(Date.now());
  const f = await fixture(t);
  await f.writeSession('big', { pad: 1100 * 1024, time: 100 });
  await f.writeSession('small', { pad: 8, time: 90 });
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1);

  await f.tick(13 * MIN);
  assert.equal(f.attemptsFor('big'), 1, 'still gated after 13 minutes');

  await f.tick(2 * MIN);
  assert.equal(f.attemptsFor('big'), 2, 'automatic round retries after the 15-minute window');
  const record = await f.latest();
  assert.equal(record.ok, false);
  assert.ok((record.pending ?? 0) > 0);
});

test('chunk-negotiated peer: big-log failures are never gated', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  f.link.chunks = true;
  await f.writeSession('big', { pad: 1100 * 1024, time: 100 });
  await f.writeSession('small', { pad: 8, time: 90 });
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 1);
  await f.tick(MIN);
  assert.equal(f.attemptsFor('big'), 2, 'sessionChunks peers retry on the next automatic round');
});
