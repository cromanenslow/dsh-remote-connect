import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bootstrapOfferChallenge, createSyncEngine, verifyBootstrapIdentity } from '../lib/sync-engine.js';
import { generateReleaseKeyPair } from '../lib/update-release.js';
import { verifyEnrollmentOffer } from '../lib/plugin-enrollment.js';

async function testPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('publisher bootstrap issues a revocable read-only grant for one exact Tailscale node', async t => {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-bootstrapped-pair-'));
  const oldHome = process.env.DSH_HOME;
  const oldAgentsHome = process.env.AGENTS_HOME;
  let engine;
  t.after(async () => {
    engine?.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    if (oldAgentsHome === undefined) delete process.env.AGENTS_HOME;
    else process.env.AGENTS_HOME = oldAgentsHome;
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-bootstrapped-pair-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  process.env.DSH_HOME = root;
  process.env.AGENTS_HOME = path.join(root, 'agents');
  const state = path.join(root, 'state', 'dsh-cross-sync');
  await fs.mkdir(state, { recursive: true });
  const [port, discoveryPort] = [await testPort(), await testPort()];
  const repository = 'example/private-sync';
  const bundle = 'example-approved-plugin';
  const keys = generateReleaseKeyPair();
  const receiver = { nodeId: 'nReceiver', publisherNodeId: 'nPublisher' };
  const intruder = { nodeId: 'nOther', publisherNodeId: receiver.publisherNodeId };
  const publisher = { mode: 'publish', transport: 'github', repository };
  await fs.writeFile(path.join(state, 'config.json'), JSON.stringify({
    deviceId: 'test-publisher', listenHost: '127.0.0.1', listenPort: port, discoveryPort,
    autoSyncEnabled: false, scopes: { sessions: true, models: true, skills: true, plugins: true }, packageUpdates: publisher,
    pluginSync: { sourcePeerId: '', bundles: [bundle], syncVersions: false },
  }));
  await fs.writeFile(path.join(state, 'package-update-signing-key.json'), JSON.stringify(keys), { mode: 0o600 });
  const skillRoot = path.join(root, 'skills', 'fixture');
  await fs.mkdir(skillRoot, { recursive: true });
  await fs.writeFile(path.join(skillRoot, 'SKILL.md'), '---\nname: fixture\ndescription: Test.\n---\nSafe fixture.\n');
  const manager = { async listBundles() {
    return [{ name: bundle, version: '1.0.0', official: false, installed: true, enabled: false, source: `${bundle}@1.0.0`,
      availability: 'profile', update: 'registry', overrides: [], rows: [{ rowId: bundle, moduleName: bundle }] }];
  } };
  let node = receiver;
  let lookups = 0;
  let delayedLookup;
  const records = new Map();
  let credentialStoreAvailable = true;
  const credentials = {async modifyRecord(key, update) {
    if (!credentialStoreAvailable) throw new Error('Unavailable fixture store');
    const result = await update(records.get(key));
    records.set(key,result);
    return result;
  }};
  engine = createSyncEngine({ get: key => ({pluginManager:manager,credentials})[key] }, {
    async bootstrapIdentity() {
      lookups++;
      if (delayedLookup) await delayedLookup();
      return node;
    },
    githubRequest: () => assert.fail('Tests must not use GitHub'),
  });
  await engine.start();
  const challenge = 'ab'.repeat(32);
  const body = { repository, deviceId: 'receiver-device', deviceName: 'Test Receiver', challenge };
  const request = async (route, { method = 'GET', body: payload, token, headers } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/sync/v1/${route}`, { method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(payload && { 'content-type': 'application/json' }), ...headers },
      ...(payload && { body: JSON.stringify(payload) }),
    });
    return { status: response.status, data: await response.json() };
  };
  const claim = (patch = {}, headers) => request('bootstrap/claim', { method: 'POST', body: { ...body, ...patch }, headers });
  const allowedNodeIds = [receiver.nodeId, intruder.nodeId];
  assert.equal((await claim()).status, 403, 'unconfigured publisher refuses');
  assert.equal(lookups, 0, 'disabled route does not call identity daemon');
  await engine.updateConfig({ bootstrap: { allowedNodeIds: [receiver.nodeId] } });
  node = null;
  assert.equal((await claim({}, { 'X-Forwarded-For': '100.100.100.4' })).status, 403);
  node = intruder;
  assert.equal((await claim()).status, 403, 'same-tailnet membership without exact node permit is insufficient');
  node = receiver;
  assert.equal((await claim({}, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await claim({ repository: 'https://github.com/example/private-sync' })).status, 400);
  assert.equal((await claim({ host: '127.0.0.1' })).status, 400, 'no host or URL is accepted');
  assert.equal((await claim({ repository: 'example/other' })).status, 403);
  credentialStoreAvailable = false;
  assert.equal((await claim()).status,503,'scoped credentials never fall back to the legacy file');
  await assert.rejects(fs.stat(path.join(state,'secrets.json')),{code:'ENOENT'});
  credentialStoreAvailable = true;
  const initial = await claim();
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.equal(initial.data.publicKey, keys.publicKey);
  assert.equal(initial.data.nodeId, receiver.publisherNodeId);
  assert.equal(initial.data.receiverNodeId, receiver.nodeId);
  assert.deepEqual(verifyEnrollmentOffer(initial.data.offer, { repository, deviceId: initial.data.device.id, receiverDeviceId: body.deviceId,
    challenge: bootstrapOfferChallenge(challenge, initial.data.token, initial.data.nodeId, initial.data.receiverNodeId), publicKey: keys.publicKey }), [bundle]);
  assert.throws(() => verifyEnrollmentOffer(initial.data.offer, { repository, deviceId: initial.data.device.id, receiverDeviceId: body.deviceId,
    challenge: bootstrapOfferChallenge(challenge, 'swapped-token', initial.data.nodeId, initial.data.receiverNodeId), publicKey: keys.publicKey }), /context did not match/);
  const { token, clientId } = initial.data;
  assert.equal((await claim({ challenge: 'cd'.repeat(32) })).data.token, token, 'fresh proofs do not rotate a matching existing grant');
  assert.equal((await claim({ deviceId: 'another-device' })).status, 409, 'an authorized node cannot substitute its DSH identity');
  await engine.updateConfig({ bootstrap: { allowedNodeIds } });
  node = intruder;
  assert.equal((await claim()).status, 409, 'a second allowlisted node cannot claim the same DSH identity');
  assert.equal((await request('hello', { token })).status, 403, 'copying the bearer to a different allowlisted node does not work');
  node = receiver;
  const scoped = await request('hello', { token });
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.data.scopes, { sessions: false, models: false, plugins: true, skills: true });
  assert.equal(scoped.data.capabilities.sessionAttachments, false);
  assert.equal((await request('manifest?scope=plugins', { token })).status, 200);
  assert.equal((await request('plugin-selection', { token })).data.selection[0].name, bundle);
  assert.equal((await request('plugin-enrollment?' + new URLSearchParams({ repository, challenge }), { token })).status, 200);
  assert.equal((await request('manifest?scope=skills', { token })).data.skills[0].relPath, 'fixture/SKILL.md');
  assert.equal((await request('skill?root=dsh&path=fixture%2FSKILL.md', { token })).status, 200);
  for (const route of ['manifest', 'manifest?scope=skills&scope=models', 'manifest?scope=models', 'manifest?scope=sessions', 'models', 'session/test', 'session-attachment/test/' + 'a'.repeat(64), 'signed-release?version=1.0.0']) {
    assert.equal((await request(route, { token })).status, 403, route);
  }
  assert.equal((await request('skill', { token, method: 'POST', body: {} })).status, 403);
  const { code } = await engine.createOrRefreshPairingCode();
  assert.equal((await request('pair/claim', { method: 'POST', body: { code, client: { deviceId: body.deviceId } } })).status, 409,
    'ordinary code flow cannot upgrade a scoped grant');
  const persisted = JSON.parse(await fs.readFile(path.join(state, 'config.json'), 'utf8'));
  assert.deepEqual(persisted.peers, [], 'sender did not add a reverse peer or start normal sync');
  assert.equal(persisted.authorizedClients[0].bootstrap.nodeId, receiver.nodeId);
  assert.deepEqual(persisted.packageUpdates, { ...publisher, sourcePeerId: '', publicKey: '' }, 'bootstrap did not rewrite update settings');
  assert.equal(JSON.stringify(persisted).includes(token), false, 'bearer not stored in config');
  let continueLookup, observeLookup;
  const looking = new Promise(resolve => { observeLookup = resolve; });
  delayedLookup = () => new Promise(resolve => { continueLookup = resolve; observeLookup(); });
  const inFlight = request('hello', { token });
  await looking;
  await engine.updateConfig({ bootstrap: { allowedNodeIds: [intruder.nodeId] } });
  continueLookup();
  delayedLookup = undefined;
  assert.equal((await inFlight).status, 403, 'an in-flight identity check cannot bypass revocation');
  assert.equal((await claim()).status, 403);
  await engine.updateConfig({ bootstrap: { allowedNodeIds } });
  assert.equal((await request('hello', { token })).status, 401, 'allowlisting again does not revive removed credentials');
  const next = (await claim()).data;
  assert.notEqual(next.token, token);
  assert.notEqual(next.clientId, clientId);
  await engine.revokeClient(next.clientId);
  assert.equal((await request('hello', { token: next.token })).status, 401);
  assert.equal((await claim()).status, 403, 'local revocation also prevents reacquiring a grant');
  await engine.updateConfig({ bootstrap: { allowedNodeIds } });
  const stale = (await claim()).data;
  assert.ok(stale.token);
  await engine.updateConfig({ packageUpdates: { ...publisher, repository: 'example/other' } });
  assert.equal((await claim({ repository: 'example/other' })).status, 403, 'allowlist does not carry to a different repository');
  assert.equal((await request('hello', { token: stale.token })).status, 401, 'repo change invalidates the stale grant permanently');
});

test('production bootstrap rejects loopback and ignores proxy-supplied identity without calling Tailscale', async () => {
  assert.equal(await verifyBootstrapIdentity({ socket: { localAddress: '127.0.0.1', remoteAddress: '100.101.102.103' },
    headers: { 'X-Forwarded-For': '100.101.102.103' } }), null);
  assert.equal(await verifyBootstrapIdentity({ socket: { localAddress: '100.101.102.103', remoteAddress: '::ffff:127.0.0.1' } }), null);
});
