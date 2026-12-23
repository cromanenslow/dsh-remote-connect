import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSyncEngine } from '../lib/sync-engine.js';

async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  await new Promise((ok, fail) => server.close(err => err ? fail(err) : ok()));
  return port;
}

test('a private paired follower mirrors allowed bundles and skills automatically after reconnection', async (t) => {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-sync-plugin-test-'));
  const env = { DSH_HOME: process.env.DSH_HOME, AGENTS_HOME: process.env.AGENTS_HOME };
  const discovery = await freePort();
  const bundle = 'example-workspace-tool';
  const optional = 'example-optional-bundle';
  const overrides = [];
  const registryOps = [];
  const setup = async (deviceName, enabled) => {
    const home = path.join(root, deviceName);
    process.env.DSH_HOME = home;
    process.env.AGENTS_HOME = path.join(home, 'agents');
    const config = path.join(home, 'state', 'dsh-cross-sync');
    await fs.mkdir(config, { recursive: true });
    const port = await freePort();
    await fs.writeFile(path.join(config, 'config.json'), JSON.stringify({ deviceName, listenHost: '127.0.0.1', listenPort: port,
      discoveryPort: discovery, autoSyncEnabled: false, scopes: { plugins: true, sessions: false, skills: true, models: false },
      pluginSync: { sourcePeerId: '', bundles: [bundle, optional] } }));
    let optionalInstalled = deviceName === 'source';
    const entry = (name, selected) => ({ name, source: `${name}@1.2.0`, version: '1.2.0', enabled: selected, official: false, installed: true, update: 'registry',
      availability: 'profile', overrides: [], rows: [{ rowId: name, moduleName: name }] });
    const pluginManager = {
      listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
      listBundles: async () => [entry(bundle, enabled), ...(optionalInstalled ? [entry(optional, false)] : [])],
      async setBundleEnabled(name, next) {
        assert.equal(name, bundle);
        overrides.push([deviceName, next]);
        const changed = next !== enabled;
        enabled = next;
        return { changed, application: 'applied' };
      },
      async inspect(spec) {
        assert.equal(deviceName, 'follower');
        assert.equal(spec, `${optional}@1.2.0`);
        registryOps.push('inspect');
        return { status: 'accepted', kind: 'registry', bundle: true, name: optional, version: '1.2.0', registry: null };
      },
      async installBundle(spec, opts) {
        assert.equal(deviceName, 'follower');
        assert.equal(spec, `${optional}@1.2.0`);
        assert.equal(opts.enabled, false);
        assert.deepEqual(opts.expected, { name: optional, version: '1.2.0' });
        registryOps.push('install');
        optionalInstalled = true;
        return { changed: true, application: 'applied', bundle: optional, version: '1.2.0' };
      },
    };
    const engine = createSyncEngine({ get: key => key === 'pluginManager' ? pluginManager : undefined });
    await engine.start();
    return { home, port, engine, config, selectLocally(value) { enabled = value; } };
  };
  let source, follower;
  try {
    source = await setup('source', true);
    follower = await setup('follower', false);
    const secret = JSON.parse(await fs.readFile(path.join(source.config, 'secrets.json'), 'utf8')).serverToken;
    const unauthorized = await fetch(`http://127.0.0.1:${source.port}/sync/v1/plugin-selection`, { headers: { authorization: `Bearer ${secret}` } });
    assert.equal(unauthorized.status, 403);
    await unauthorized.body.cancel();
    const { code } = await source.engine.createOrRefreshPairingCode();
    const { peer } = await follower.engine.pairWithCode(`${code}@127.0.0.1:${source.port}`);
    const choices = await follower.engine.fetchPluginChoices(peer.id);
    assert.deepEqual(choices, [
      { name: optional, version: '1.2.0', enabled: false },
      { name: bundle, version: '1.2.0', enabled: true },
    ]);
    assert.deepEqual(registryOps, [], 'reading the source list does not approve or install it');
    const first = await follower.engine.syncPeer(peer.id);
    assert.equal(first.ok, true, first.error);
    assert.deepEqual(overrides, [], 'only an explicit authoritative source may change state');
    await follower.engine.updateConfig({ pluginSync: { sourcePeerId: peer.id, bundles: [bundle] } });
    const directory = path.join(source.home, 'skills', 'example');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: example\ndescription: Test skill\n---\nSkill content.\n');
    await fs.writeFile(path.join(directory, '.env'), 'NOT_A_REAL_CREDENTIAL=fixture\n');
    const preview = await follower.engine.syncPeer(peer.id, { dryRun: true });
    assert.equal(preview.pluginCandidates, 1);
    assert.deepEqual(overrides, []);
    const result = await follower.engine.syncPeer(peer.id);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.pulled.plugins, 1);
    assert.equal(result.pulled.skills, 1);
    assert.deepEqual(overrides, [['follower', true]]);
    assert.match(await fs.readFile(path.join(follower.home, 'skills', 'example', 'SKILL.md'), 'utf8'), /Skill content/);
    await assert.rejects(fs.stat(path.join(follower.home, 'skills', 'example', '.env')), { code: 'ENOENT' });
    await follower.engine.syncPeer(peer.id, { scope: 'plugins' });
    assert.deepEqual(overrides, [['follower', true]], 'unchanged settings are never applied again');
    await follower.engine.updateConfig({ pluginSync: { sourcePeerId: peer.id, bundles: [bundle, optional] } });
    const noInstall = await follower.engine.syncPeer(peer.id, { scope: 'plugins' });
    assert.equal(noInstall.pluginResults.find(row => row.name === optional)?.reason, 'not-installed');
    assert.deepEqual(registryOps, [], 'allowlisting a missing name alone does not install it');
    await assert.rejects(follower.engine.updateConfig({ pluginSync: { sourcePeerId: peer.id, bundles: [bundle, optional], syncVersions: 'true' } }), /Invalid trusted plugin/);
    await follower.engine.updateConfig({ pluginSync: { sourcePeerId: peer.id, bundles: [bundle, optional], syncVersions: true } });
    const versionPreview = await follower.engine.syncPeer(peer.id, { scope: 'plugins', dryRun: true });
    assert.equal(versionPreview.pluginCandidates, 2);
    assert.deepEqual(registryOps, [], 'preview never installs');

    // Drive the real sync timer, not an explicit call to syncPeer. Stop the
    // source first: a temporarily unavailable peer must not disable the timer.
    t.mock.timers.enable({ apis: ['setInterval'] });
    await follower.engine.updateConfig({ autoSyncEnabled: true, autoSyncIntervalMinutes: 1 });
    await source.engine.updateConfig({ serverEnabled: false });
    source.selectLocally(false);
    const text = 'Skill content changed while the peer was offline.\n';
    await fs.writeFile(path.join(directory, 'SKILL.md'), text);
    // Skill conflict resolution compares timestamps across hosts.
    const later = new Date(Date.now() + 2000);
    await fs.utimes(path.join(directory, 'SKILL.md'), later, later);
    const waitFor = async (predicate) => {
      for (let i = 0; i < 100; i++) {
        if (await predicate()) return;
        await delay(25);
      }
      assert.fail('Automatic sync did not reach the expected state');
    };
    t.mock.timers.tick(60_000);
    await waitFor(async () => (await follower.engine.getState({ trackModels: false })).peers[0].lastStatus === 'error');
    assert.deepEqual(overrides, [['follower', true]]);
    await source.engine.updateConfig({ serverEnabled: true });
    t.mock.timers.tick(60_000);
    await waitFor(async () => (await follower.engine.getState({ trackModels: false })).peers[0].lastStatus === 'ok');
    assert.deepEqual(overrides, [['follower', true], ['follower', false]]);
    assert.deepEqual(registryOps, ['inspect', 'install']);
    const latest = (await follower.engine.getState({ trackModels: false })).history[0];
    assert.equal(latest.pluginResults.find(row => row.name === optional)?.versionAction, 'install');
    assert.equal(await fs.readFile(path.join(follower.home, 'skills', 'example', 'SKILL.md'), 'utf8'), text);
  } finally {
    source?.engine.dispose(); follower?.engine.dispose();
    for (const [key, value] of Object.entries(env)) value === undefined ? delete process.env[key] : process.env[key] = value;
    // Only the unique test tree created above is removed.
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-sync-plugin-test-[a-zA-Z0-9]+$/);
    await fs.rm(root, { recursive: true, force: true });
  }
});
