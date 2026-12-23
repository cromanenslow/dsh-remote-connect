// Run with DSH's Node runtime: node --test test/native-update-hmr.test.js
// If the Node builtin-loader addon is unavailable, pass --expose-internals.
// No installed profile, background server or real peer is touched by this test.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createSignedRelease, generateReleaseKeyPair, verifySignedRelease } from '../lib/update-release.js';
import { createSyncEngine } from '../lib/sync-engine.js';

const packageName = '@local/dsh-cross-sync';
const rowId = 'dsh-cross-sync';
const patch = "- insert:\n    - id: dsh-cross-sync\n      name: '@local/dsh-cross-sync'\n      config: {}\n";
const profilePatch = "- insert:\n    - id: timer\n      name: '@deepseek-ai/cordis-plugin-timer'\n    - id: hmr\n      name: '@deepseek-ai/dsh-hmr'\n      config: { root: [] }\n";
const probeKey = 'dsh-cross-sync/test/native-update-hmr';
const bundleDir = fileURLToPath(new URL('../', import.meta.url));

async function locateDsh() {
  if (process.env.DSH_INSTALL_DIR) return process.env.DSH_INSTALL_DIR;
  if (process.platform === 'win32') return;
  const cli = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .map(dir => path.join(dir, 'dsh')).find(existsSync);
  if (cli) return path.dirname(path.dirname(await realpath(cli)));
}

// The fixture executes the production installer from inside the linked module
// being replaced, with the production live-revision handshake (no fake HMR or waiter).
function fixtureEntry(version, behavior) {
  return [
    "import { dirname } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "import { announceLiveRevision, installVerifiedRelease } from './lib/update-install.js';",
    ...(behavior === 'pending' ? ["export const inject = ['fixtureMissingUpdateService'];"] : []),
    `const version = ${JSON.stringify(version)};`,
    `const probe = globalThis[Symbol.for(${JSON.stringify(probeKey)})];`,
    'const packageDir = dirname(fileURLToPath(import.meta.url));',
    'export function apply(ctx) {',
    ...(behavior === 'throw' ? ["  throw new Error('intentional fixture activation failure');"] : []),
    '  ctx.effect(() => {',
    '    const forget = announceLiveRevision(packageDir, version);',
    '    const instance = { version, update: verified => installVerifiedRelease({',
    "      packageDir, verified, installedVersion: version, hmr: ctx.get('hmr'),",
    '    }) };',
    '    probe.active = instance;',
    "    probe.events.push(['start', version]);",
    '    return () => {',
    '      forget();',
    '      if (probe.active === instance) probe.active = undefined;',
    "      probe.events.push(['stop', version]);",
    '    };',
    '  });',
    '}',
  ].join('\n');
}

async function writeBundle(directory, version, behavior, template = bundleDir) {
  await mkdir(directory);
  const manifest = JSON.parse(await readFile(path.join(template, 'package.json'), 'utf8'));
  for (const item of ['README.md', 'client.js', 'icon.svg', 'lib', 'locale']) {
    await cp(path.join(template, item), path.join(directory, item), { recursive: true });
  }
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ ...manifest, version }));
  await writeFile(path.join(directory, 'cordis.patch.yml'), patch);
  await writeFile(path.join(directory, 'index.js'), fixtureEntry(version, behavior));
}

test('the real DSH HMR replaces a running linked bundle and restores it after activation failures', { timeout: 45000 }, async t => {
  const installDir = await locateDsh();
  assert.ok(installDir, 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package directory');
  const installAnchor = path.join(installDir, 'package.json');
  const requireDsh = createRequire(installAnchor);
  const native = specifier => import(pathToFileURL(requireDsh.resolve(specifier)).href);
  const { boot, createRuntimeResolution, loadProfileDirectory, PluginPackages, readProfilePatches } =
    await native('@deepseek-ai/dsh-app-boot');

  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(tmp, 'dsh-native-update-hmr-'));
  const home = path.join(root, 'home');
  const dir = path.join(home, 'profiles', 'fixture');
  const linked = path.join(root, 'linked-worktree');
  const linkPath = path.join(dir, 'node_modules', '@local', 'dsh-cross-sync');
  const config = path.join(dir, 'cordis.yml');
  const patchPath = path.join(dir, 'cordis.patch.yml');
  const probe = { active: undefined, events: [] };
  globalThis[Symbol.for(probeKey)] = probe;
  let ctx;
  t.after(async () => {
    try { await ctx?.fiber.dispose(); }
    finally {
      delete globalThis[Symbol.for(probeKey)];
      assert.equal(path.dirname(root), tmp);
      assert.match(path.basename(root), /^dsh-native-update-hmr-/);
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });

  await mkdir(path.dirname(linkPath), { recursive: true });
  await writeBundle(linked, '1.2.0');
  await symlink(linked, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(config, '[]\n');
  await writeFile(patchPath, profilePatch);
  const profileManifest = JSON.stringify({ private: true, dependencies: { [packageName]: 'link:../../../linked-worktree' },
    dsh: { profile: { bundles: [packageName] } } });
  await writeFile(path.join(dir, 'package.json'), profileManifest);

  const startup = new Set();
  const profile = loadProfileDirectory('dsh', dir, installAnchor);
  const resolution = await createRuntimeResolution({ installAnchor, home, profile });
  const profileContext = { cwd: root, dir, home, installAnchor, name: 'fixture', overlayPaths: [], patchPath,
    startedBundles: [packageName], telemetryDisabledEnv: '1' };
  ctx = await boot('dsh', config, readProfilePatches('dsh', profileContext, profile), async host => {
    host.provide('profileContext', profileContext);
    host.provide('appReady', { onReady(fn) { startup.add(fn); return () => startup.delete(fn); } });
    await host.plugin(PluginPackages, { resolution });
  });
  for (const notify of startup) notify();
  startup.clear();
  const hmr = ctx.get('hmr');
  assert.equal(typeof hmr?.reconcileProfile, 'function');
  await assert.rejects(hmr.reconcileProfile([rowId]), /must run inside runExclusive/);
  const loaderRow = () => [...ctx.loader.entries()].find(entry => entry.options.id === rowId);
  assert.equal(loaderRow()?.id, `include:${rowId}`);
  assert.equal(probe.active?.version, '1.2.0');
  const old = probe.active;

  const keys = generateReleaseKeyPair();
  async function verifiedRelease(version, installedVersion, behavior) {
    const source = path.join(root, `release-${version}`);
    await writeBundle(source, version, behavior, linked);
    if (behavior) await writeFile(path.join(source, 'lib', 'new-rollback-fixture.js'), 'export {};');
    const signed = await createSignedRelease({ packageDir: source, privateKey: keys.privateKey });
    return verifySignedRelease(signed, { publicKey: keys.publicKey, installedVersion });
  }

  const firstFiber = loaderRow().fiber.uid;
  assert.deepEqual(await old.update(await verifiedRelease('1.2.1', '1.2.0')), { status: 'applied', version: '1.2.1' });
  assert.notEqual(loaderRow().fiber.uid, firstFiber);
  assert.notEqual(probe.active, old);
  assert.equal(probe.active?.version, '1.2.1');
  assert.deepEqual(probe.events, [['start', '1.2.0'], ['stop', '1.2.0'], ['start', '1.2.1']]);
  assert.equal(await realpath(linkPath), linked);
  const stable = await readFile(path.join(linked, 'index.js'));
  const stableManifest = await readFile(path.join(linked, 'package.json'));

  for (const [version, behavior, cause] of [
    ['1.2.2', 'throw', /intentional fixture activation failure/],
    // A pending plugin would be a warning without the *raw* required row ID.
    ['1.2.3', 'pending', /dsh-cross-sync.*pending.*fixtureMissingUpdateService/],
  ]) {
    const verified = await verifiedRelease(version, '1.2.1', behavior);
    const prior = probe.active;
    const priorFiber = loaderRow().fiber.uid;
    const priorEvents = probe.events.length;
    await assert.rejects(prior.update(verified), error => {
      assert.match(error.message, /previous version was restored/);
      assert.match(error.cause?.message ?? '', cause);
      return true;
    });
    assert.notEqual(loaderRow().fiber.uid, priorFiber);
    assert.notEqual(probe.active, prior);
    assert.equal(probe.active?.version, '1.2.1');
    assert.deepEqual(probe.events.slice(priorEvents), [['stop', '1.2.1'], ['start', '1.2.1']]);
    assert.deepEqual(await readFile(path.join(linked, 'index.js')), stable);
    assert.deepEqual(await readFile(path.join(linked, 'package.json')), stableManifest);
    assert.equal(existsSync(path.join(linked, 'lib', 'new-rollback-fixture.js')), false);
  }
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), profileManifest);
  assert.equal(await readFile(patchPath, 'utf8'), profilePatch);
});

test('a one-time trusted follower keeps polling across two real DSH hot reloads', { timeout: 45000 }, async t => {
  const installDir = await locateDsh();
  assert.ok(installDir, 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package directory');
  const installAnchor = path.join(installDir, 'package.json');
  const requireDsh = createRequire(installAnchor);
  const native = specifier => import(pathToFileURL(requireDsh.resolve(specifier)).href);
  const { boot, createRuntimeResolution, loadProfileDirectory, PluginPackages, readProfilePatches } = await native('@deepseek-ai/dsh-app-boot');
  const { version: dshVersion } = JSON.parse(await readFile(installAnchor, 'utf8'));
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(tmp, 'dsh-native-peer-hmr-'));
  const publisherHome = path.join(root, 'source-home'), home = path.join(root, 'follower-home');
  const packageDir = path.join(root, 'publisher'), linked = path.join(root, 'follower');
  const previousHome = process.env.DSH_HOME, previousAgents = process.env.AGENTS_HOME;
  const key = Symbol.for('dsh-cross-sync/test/automatic-hmr');
  const observed = globalThis[key] = { dshVersion, events: [] };
  let ctx, publisher;
  t.after(async () => {
    try { await ctx?.fiber.dispose(); }
    finally {
      publisher?.dispose();
      delete globalThis[key];
      for (const [name, old] of [['DSH_HOME',previousHome],['AGENTS_HOME',previousAgents]]) old === undefined ? delete process.env[name] : process.env[name] = old;
      assert.equal(path.dirname(root), tmp);
      assert.match(path.basename(root), /^dsh-native-peer-hmr-/);
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  const tcpPorts = [];
  const reserved = [createServer(), createServer()];
  try {
    for (const server of reserved) {
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      tcpPorts.push(server.address().port);
    }
  } finally { await Promise.all(reserved.map(server => new Promise(resolve => server.close(resolve)))); }
  for (const [slot, folder] of [publisherHome, home].entries()) {
    const state = path.join(folder, 'state', 'dsh-cross-sync');
    await mkdir(state, { recursive: true });
    await writeFile(path.join(state, 'config.json'), JSON.stringify({
      deviceName: slot ? 'follower' : 'publisher', listenHost: '127.0.0.1', listenPort: tcpPorts[slot], discoveryPort: tcpPorts[slot],
      tailscaleOnly: true, autoSyncEnabled: false, scopes: { sessions: false, skills: false, models: false, plugins: false },
    }));
  }
  for (const remote of [packageDir, linked]) await writeBundle(remote, '1.2.0');
  async function setRelease(directory, version) {
    const manifestFile = path.join(directory, 'package.json');
    const metadata = JSON.parse(await readFile(manifestFile, 'utf8'));
    await writeFile(path.join(directory, 'index.js'), [
      "import { createSyncEngine } from './lib/sync-engine.js';",
      `const probe = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];`,
      `export const revision = ${JSON.stringify(version)};`,
      'export function apply(ctx) {',
      '  ctx.effect(() => {',
      '    const engine = createSyncEngine(ctx, { intervalMs: 50, getRuntimeVersion: async () => probe.dshVersion });',
      '    probe.active = engine;',
      "    void engine.start().then(() => probe.events.push(['start', revision]), error => { probe.error = error; });",
      "    return () => { engine.dispose(); probe.events.push(['stop', revision]); };",
      '  });',
      '}',
    ].join('\n'));
    await writeFile(manifestFile, JSON.stringify({ ...metadata, version }));
  }
  await setRelease(packageDir, '1.2.0');
  await setRelease(linked, '1.2.0');
  async function startPublisher() {
    process.env.DSH_HOME = publisherHome;
    process.env.AGENTS_HOME = path.join(publisherHome, 'agents');
    publisher = createSyncEngine({ get() {} }, { packageDir, intervalMs: 50 });
    process.env.DSH_HOME = home;
    process.env.AGENTS_HOME = path.join(home, 'agents');
    await publisher.start();
  }
  await startPublisher();

  const dir = path.join(home, 'profiles', 'fixture');
  const linkPath = path.join(dir, 'node_modules', '@local', 'dsh-cross-sync');
  const config = path.join(dir, 'cordis.yml'), patchPath = path.join(dir, 'cordis.patch.yml');
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(linked, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(config, '[]\n');
  await writeFile(patchPath, profilePatch);
  const profileManifest = JSON.stringify({ private: true, dependencies: { [packageName]: 'link:../../../follower' }, dsh: { profile: { bundles: [packageName] } } });
  await writeFile(path.join(dir, 'package.json'), profileManifest);
  const startup = new Set();
  const profile = loadProfileDirectory('dsh', dir, installAnchor);
  const resolution = await createRuntimeResolution({ installAnchor, home, profile });
  const profileContext = { cwd: root, dir, home, installAnchor, name: 'fixture', overlayPaths: [], patchPath, startedBundles: [packageName], telemetryDisabledEnv: '1' };
  ctx = await boot('dsh', config, readProfilePatches('dsh', profileContext, profile), async host => {
    host.provide('profileContext', profileContext);
    host.provide('appReady', { onReady(fn) { startup.add(fn); return () => startup.delete(fn); } });
    await host.plugin(PluginPackages, { resolution });
  });
  for (const notify of startup) notify();
  startup.clear();

  const eventual = async (message, predicate) => {
    for (let i = 0; i < 180; i++) {
      if (observed.error) throw observed.error;
      if (predicate()) return;
      await wait(50);
    }
    assert.fail(`${message}; source=${JSON.stringify(publisher.getUpdateState())}; follower=${JSON.stringify(observed.active?.getUpdateState())}`);
  };
  await eventual('initial follower start', () => observed.events[0]?.[1] === '1.2.0');
  const { code } = await publisher.createOrRefreshPairingCode();
  const { peer } = await observed.active.pairWithCode(code, { hostOverride: `http://127.0.0.1:${tcpPorts[0]}` });
  await publisher.updateConfig({ packageUpdates: { mode: 'publish' } });
  await eventual('start publishing', () => publisher.getUpdateState().phase === 'publishing');
  const { publicKey } = publisher.getUpdateState();
  await observed.active.updateConfig({ packageUpdates: { mode: 'follow', sourcePeerId: peer.id, publicKey } });
  await eventual('initial trust established', () => observed.active.getUpdateState().phase === 'current');
  const followerConfig = await readFile(path.join(home, 'state', 'dsh-cross-sync', 'config.json'));
  for (const version of ['1.2.1', '1.2.2']) {
    await setRelease(packageDir, version);
    publisher.dispose();
    await startPublisher();
    await eventual(`follower auto-applied and resumed checks after ${version}`, () =>
      observed.events.some(([event, v]) => event === 'start' && v === version)
      && observed.active.getUpdateState().phase === 'current' && observed.active.getUpdateState().version === version);
  }
  assert.deepEqual(observed.events, [['start','1.2.0'],['stop','1.2.0'],['start','1.2.1'],['stop','1.2.1'],['start','1.2.2']]);
  assert.deepEqual(await readFile(path.join(home, 'state', 'dsh-cross-sync', 'config.json')), followerConfig);
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), profileManifest);
});
