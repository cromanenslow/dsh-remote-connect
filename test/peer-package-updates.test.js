import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createSyncEngine } from '../lib/sync-engine.js';
import { announceLiveRevision } from '../lib/update-install.js';

const packageSource = fileURLToPath(new URL('../', import.meta.url));
const portableEntries = ['package.json', 'cordis.patch.yml', 'index.js', 'client.js', 'README.md', 'icon.svg', 'lib', 'locale'];
const loopback = '127.0.0.1';
const intervalMs = 50;
const base = '9.1.0', first = '9.1.1', second = '9.1.2', broken = '9.1.3';
const marker = version => `export const fixtureRevision = '${version}';\n`;
const readJSON = async filename => JSON.parse(await fs.readFile(filename, 'utf8'));

async function reservePort(protocol) {
  const socket = protocol === 'tcp' ? createServer() : createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    if (protocol === 'tcp') socket.listen(0, loopback, resolve);
    else socket.bind(0, loopback, resolve);
  });
  return { port: socket.address().port, close: () => new Promise(resolve => socket.close(resolve)) };
}

async function writeRevision(dir, version) {
  const manifestPath = path.join(dir, 'package.json');
  const manifest = await readJSON(manifestPath);
  await fs.writeFile(path.join(dir, 'index.js'), marker(version));
  await fs.writeFile(path.join(dir, 'client.js'), marker(version));
  // Keep this edit local to the publisher, and change its version last.
  const draft = path.join(dir, '.fixture-manifest');
  await fs.writeFile(draft, JSON.stringify({ ...manifest, version }));
  await fs.rename(draft, manifestPath);
}

function createIsolatedEngine(peer, hmr, runningVersion, getRuntimeVersion) {
  const saved = { DSH_HOME: process.env.DSH_HOME, AGENTS_HOME: process.env.AGENTS_HOME };
  try {
    process.env.DSH_HOME = peer.home;
    process.env.AGENTS_HOME = path.join(peer.home, 'agents');
    const engine = createSyncEngine({ get: name => name === 'hmr' ? hmr : undefined }, {
      packageDir: peer.packageDir, intervalMs, getRuntimeVersion,
      ...(runningVersion && { getRunningVersion: runningVersion }),
    });
    peer.engine = engine;
    return engine;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function waitFor(engine, description, condition) {
  const deadline = performance.now() + 4_000;
  let state;
  do {
    state = engine.getUpdateState();
    if (condition(state)) return state;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(`${description}; last update state: ${JSON.stringify(state)}`);
}

async function snapshot(dir) {
  const files = (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter(item => item.isFile());
  return Object.fromEntries(await Promise.all(files.map(async ({ parentPath, name }) => {
    const file = path.join(parentPath, name);
    return [path.relative(dir, file), await fs.readFile(file)];
  })));
}

test('paired private engine polls signed package releases and rolls back a failed activation without retrying it', { timeout: 20_000 }, async t => {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-cross-sync-peer-update-'));
  const devices = [], reservations = [];
  let forgetLive;
  t.after(async () => {
    for (const device of devices) device.engine?.dispose();
    forgetLive?.();
    await Promise.all(reservations.splice(0).map(listener => listener.close()));
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-cross-sync-peer-update-[a-zA-Z0-9]+$/);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function setupDevice(name, source = packageSource) {
    const basedir = path.join(root, name);
    const home = path.join(basedir, 'home');
    const stateDir = path.join(home, 'state', 'dsh-cross-sync');
    const packageDir = path.join(basedir, 'linked-packages', 'dsh-cross-sync');
    const otherPackage = path.join(path.dirname(packageDir), 'unrelated');
    const peer = { home, stateDir, packageDir, otherPackage };
    devices.push(peer);
    const tcp = await reservePort('tcp');
    reservations.push(tcp);
    const udp = await reservePort('udp');
    reservations.push(udp);
    peer.origin = `http://${loopback}:${tcp.port}`;
    await Promise.all([stateDir, packageDir, otherPackage, path.join(home, 'agents')].map(dir => fs.mkdir(dir, { recursive: true })));
    await fs.writeFile(path.join(stateDir, 'config.json'), JSON.stringify({
      deviceName: name, listenHost: loopback, listenPort: tcp.port, discoveryPort: udp.port,
      tailscaleOnly: true, keepAwake: false, autoSyncEnabled: false,
      scopes: { sessions: false, skills: false, models: false, plugins: false },
    }));
    await fs.writeFile(path.join(home, 'agents', 'local-data.txt'), `${name}: private data`);
    await fs.writeFile(path.join(otherPackage, 'index.js'), `${name}: an unrelated package`);
    for (const entry of portableEntries) await fs.cp(path.join(source, entry), path.join(packageDir, entry), { recursive: true });
    await fs.writeFile(path.join(packageDir, 'local-only.txt'), `${name}: excluded from releases`);
    await writeRevision(packageDir, base);
    return peer;
  }

  const publisher = await setupDevice('publisher');
  const follower = await setupDevice('follower', publisher.packageDir);
  await Promise.all(reservations.splice(0).map(listener => listener.close()));
  const originalFetch = globalThis.fetch;
  const offers = [];
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const target = new URL(input);
    assert.equal(target.origin, publisher.origin, 'the test must not contact any host except the isolated loopback publisher');
    assert.ok(['/sync/v1/pair/claim', '/sync/v1/hello', '/sync/v1/signed-release'].includes(target.pathname), `unexpected route: ${target.pathname}`);
    if (target.pathname.endsWith('/signed-release')) offers.push(target.searchParams.get('version'));
    return originalFetch(input, { ...init, signal: init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(3_000)]) : AbortSignal.timeout(3_000) });
  });

  const reconcileVersions = [];
  let activeVersion = base;
  let runtimeReads = 0;
  let exclusive = false;
  const hmr = {
    async runExclusive(callback) {
      assert.equal(exclusive, false);
      exclusive = true;
      try { return await callback(); } finally { exclusive = false; }
    },
    async reconcileProfile(ids) {
      assert.equal(exclusive, true);
      assert.deepEqual(ids, ['dsh-cross-sync']);
      const { version } = await readJSON(path.join(follower.packageDir, 'package.json'));
      reconcileVersions.push(version);
      for (const entry of ['index.js', 'client.js']) assert.equal(await fs.readFile(path.join(follower.packageDir, entry), 'utf8'), marker(version));
      if (version === broken) return { warnings: ['fixture rejected activation'] };
      forgetLive?.();
      forgetLive = announceLiveRevision(follower.packageDir, version);
      activeVersion = version;
      return { warnings: [], pending: [] };
    },
  };
  const followerEngine = createIsolatedEngine(follower, hmr, () => activeVersion, async () => {
    runtimeReads++;
    return '0.2.3';
  });
  await createIsolatedEngine(publisher).start();
  await followerEngine.start();
  const { code } = await publisher.engine.createOrRefreshPairingCode();
  const { peer } = await followerEngine.pairWithCode(code, { hostOverride: publisher.origin });
  assert.equal(peer.hasToken, true);
  assert.equal(peer.url, publisher.origin);
  await publisher.engine.updateConfig({ packageUpdates: { mode: 'publish' } });
  const { publicKey, fingerprint } = await waitFor(publisher.engine, 'initial publication', state => state.phase === 'publishing' && state.availableVersion === base);
  assert.ok(publicKey);
  const publisherSecrets = await readJSON(path.join(publisher.stateDir, 'secrets.json'));
  const followerSecrets = await fs.readFile(path.join(follower.stateDir, 'secrets.json'));
  const publisherConfig = await readJSON(path.join(publisher.stateDir, 'config.json'));
  const offerURL = `${publisher.origin}/sync/v1/signed-release?version=9.0.0`;
  for (const [headers, status] of [[{}, 401], [{ authorization: `Bearer ${publisherSecrets.serverToken}` }, 403]]) {
    const response = await fetch(offerURL, { headers });
    assert.equal(response.status, status);
    await response.arrayBuffer();
  }

  const baseline = await snapshot(follower.packageDir);
  const otherPackage = await snapshot(follower.otherPackage);
  const localData = await snapshot(path.join(follower.home, 'agents'));
  await followerEngine.updateConfig({ packageUpdates: { mode: 'follow', sourcePeerId: peer.id, publicKey } });
  await waitFor(followerEngine, 'follower observed its base version', state => state.phase === 'current' && state.version === base);
  const followerConfig = await fs.readFile(path.join(follower.stateDir, 'config.json'));
  assert.deepEqual(await snapshot(follower.packageDir), baseline);
  assert.deepEqual(reconcileVersions, []);

  // After one-time pairing and pinning, only the publisher is edited or restarted.
  // The follower uses the real timer, authenticated HTTP and installer throughout.
  async function publish(version) {
    await writeRevision(publisher.packageDir, version);
    await waitFor(publisher.engine, 'publisher refuses to sign a version not yet loaded',
      state => state.phase === 'error' && /local plugin version has not loaded/.test(state.detail));
    publisher.engine.dispose();
    await createIsolatedEngine(publisher).start();
    const state = await waitFor(publisher.engine, `publisher signed ${version}`,
      state => state.phase === 'publishing' && state.availableVersion === version);
    assert.equal(state.publicKey, publicKey);
    assert.equal(state.fingerprint, fingerprint);
    const config = await readJSON(path.join(publisher.stateDir, 'config.json'));
    assert.equal(config.deviceId, publisherConfig.deviceId);
    assert.equal(config.listenPort, publisherConfig.listenPort);
    assert.deepEqual(await readJSON(path.join(publisher.stateDir, 'secrets.json')), publisherSecrets);
  }

  async function assertInstalled(version) {
    const expected = await snapshot(publisher.packageDir);
    expected['local-only.txt'] = baseline['local-only.txt'];
    await waitFor(followerEngine, `follower activated ${version}`,
      state => ['applied', 'current'].includes(state.phase) && state.version === version);
    assert.equal(activeVersion, version);
    assert.deepEqual(await snapshot(follower.packageDir), expected);
  }

  await publish(first);
  await assertInstalled(first);
  await publish(second);
  await assertInstalled(second);
  assert.deepEqual(reconcileVersions, [first, second]);
  const beforeFailure = await snapshot(follower.packageDir);

  await fs.writeFile(path.join(publisher.packageDir, 'lib', 'fixture-new.js'), 'export {};\n');
  await publish(broken);
  const badPublisherPackage = await snapshot(publisher.packageDir);
  await waitFor(followerEngine, 'follower reports restored version after failed activation',
    state => state.phase === 'error' && state.version === second && state.availableVersion === broken && reconcileVersions.at(-1) === second);
  assert.deepEqual(reconcileVersions, [first, second, broken, second]);
  assert.equal(activeVersion, second);
  assert.deepEqual(await snapshot(follower.packageDir), beforeFailure, 'rollback restores existing bytes and removes the failed release’s new file');

  const beforeRejectedPoll = runtimeReads;
  await waitFor(followerEngine, 'the timer checked the same signed release again without reinstalling it',
    state => runtimeReads >= beforeRejectedPoll + 2 && state.phase === 'error' && state.availableVersion === broken && /was not retried automatically/.test(state.detail));
  assert.deepEqual(reconcileVersions, [first, second, broken, second]);
  for (const version of [base, first, second]) assert.ok(offers.includes(version), `no HTTP offer requested at ${version}`);
  assert.deepEqual(await snapshot(follower.packageDir), beforeFailure);
  assert.deepEqual(await snapshot(publisher.packageDir), badPublisherPackage);
  assert.deepEqual(await snapshot(follower.otherPackage), otherPackage);
  assert.deepEqual(await snapshot(path.join(follower.home, 'agents')), localData);
  assert.deepEqual(await fs.readFile(path.join(follower.stateDir, 'config.json')), followerConfig);
  assert.deepEqual(await fs.readFile(path.join(follower.stateDir, 'secrets.json')), followerSecrets);
  assert.deepEqual(await readJSON(path.join(follower.stateDir, 'package-update-rejected.json')), { version: broken, fingerprint });
});
