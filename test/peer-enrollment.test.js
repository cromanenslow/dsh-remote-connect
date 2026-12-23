import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSyncEngine } from '../lib/sync-engine.js';
import { generateReleaseKeyPair } from '../lib/update-release.js';

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

test('one repository instruction enrolls a paired receiver using its already-pinned signing key', async t => {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-repo-enrollment-'));
  const env = { DSH_HOME: process.env.DSH_HOME, AGENTS_HOME: process.env.AGENTS_HOME };
  const engines = [];
  t.after(async () => {
    for (const engine of engines) engine.dispose();
    for (const [key,value] of Object.entries(env)) value === undefined ? delete process.env[key] : process.env[key] = value;
    assert.equal(path.dirname(root),parent);
    assert.match(path.basename(root),/^dsh-repo-enrollment-/);
    await fs.rm(root,{recursive:true,force:true});
  });
  const repository = 'fixture/dsh-cross-sync';
  const bundle = 'example-approved-plugin';
  const newBundle = 'example-added-later';
  const unrelated = 'example-machine-specific';
  const keys = generateReleaseKeyPair();
  const foreignScope = 'not-the-signer-plugin';
  const nativeActions = [];
  const discovery = await freePort();

  const setup = async (label, { signer, publicKey, bundles = [], extra = [] } = {}) => {
    const home = path.join(root,label);
    process.env.DSH_HOME = home;
    process.env.AGENTS_HOME = path.join(home,'agents');
    const dir = path.join(home,'state','dsh-cross-sync');
    await fs.mkdir(dir,{recursive:true});
    const port = await freePort();
    const rows = new Map();
    const add = (name, enabled) => rows.set(name,{ name, version:'1.0.0', source:`${name}@1.0.0`, enabled,
      official:false, installed:true, availability:'profile', update:'registry', overrides:[], rows:[{rowId:name,moduleName:name}] });
    for (const name of [...bundles,...extra]) add(name, name === unrelated);
    const packageUpdates = signer ? { mode:'publish', transport:'github', repository }
      : publicKey ? { mode:'follow', transport:'github', repository, publicKey } : { mode:'off' };
    if (signer) await fs.writeFile(path.join(dir,'package-update-signing-key.json'),JSON.stringify(signer),{mode:0o600});
    await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({ deviceName:label, listenHost:'127.0.0.1', listenPort:port,
      discoveryPort:discovery, autoSyncEnabled:true, autoSyncIntervalMinutes:1440,
      scopes:{ sessions:false, skills:true, models:false, plugins:Boolean(signer) }, pluginSync:{ sourcePeerId:'', bundles }, packageUpdates }));
    const manager = {
      listBundles:async()=>[...rows.values()], listVersionExemptions:()=>({exemptions:{},warnings:[]}),
      inspect:async spec=>({status:'accepted',kind:'registry',name:spec.split('@')[0],version:'1.0.0',bundle:true}),
      async installBundle(spec, {expected,enabled}) {
        assert.equal(label,'receiver');
        assert.equal(spec,`${expected.name}@${expected.version}`);
        assert.equal(enabled,false);
        nativeActions.push(expected.name);
        add(expected.name,false);
        return { application:'applied', changed:true, bundle:expected.name, version:expected.version };
      },
      async setBundleEnabled() { assert.fail('Enrollment may not change the unrelated enabled plugin; fixtures are inactive'); },
    };
    const engine=createSyncEngine({get:key=>key==='pluginManager'?manager:undefined}, {intervalMs:50_000});
    await engine.start();
    engines.push(engine);
    return {engine,dir,home,port,rows};
  };

  const source=await setup('publisher',{signer:keys,bundles:[bundle],extra:[newBundle]});
  const spoof=await setup('other-pair',{signer:generateReleaseKeyPair(),bundles:[foreignScope]});
  const receiver=await setup('receiver',{publicKey:keys.publicKey,extra:[unrelated]});
  const pair=async sender=>{const {code}=await sender.engine.createOrRefreshPairingCode();return receiver.engine.pairWithCode(`${code}@127.0.0.1:${sender.port}`);};
  await assert.rejects(receiver.engine.enrollSharedPlugins(repository),/还没和主机/);
  await assert.rejects(receiver.engine.enrollSharedPlugins('other/other-repo'),/还没信任/);
  await assert.rejects(receiver.engine.enrollSharedPlugins('https://other.example/fixture/dsh-cross-sync'),/GitHub 仓库地址/);
  const {peer:otherPeer}=await pair(spoof);
  await assert.rejects(receiver.engine.enrollSharedPlugins(repository),/没有找到可验证/);
  assert.equal((await receiver.engine.getState()).config.scopes.plugins,false);
  const {peer}=await pair(source);
  const token=JSON.parse(await fs.readFile(path.join(source.dir,'secrets.json'),'utf8')).serverToken;
  const direct=await fetch(`http://127.0.0.1:${source.port}/sync/v1/plugin-enrollment?repository=${encodeURIComponent(repository)}&challenge=${'ab'.repeat(32)}`,
    {headers:{authorization:`Bearer ${token}`}});
  assert.equal(direct.status,403,'legacy server token cannot request enrollment proofs');
  await direct.body.cancel();
  const skillsDir=path.join(source.home,'skills','fixture');
  await fs.mkdir(skillsDir,{recursive:true});
  const skill='---\nname: fixture\ndescription: Enrollment fixture\n---\nAn ordinary skill.\n';
  await fs.writeFile(path.join(skillsDir,'SKILL.md'),skill);

  await receiver.engine.updateConfig({scopes:{skills:false}});
  await assert.rejects(receiver.engine.enrollSharedPlugins(repository),/已关掉技能/);
  await receiver.engine.updateConfig({scopes:{skills:true},pluginSync:{sourcePeerId:otherPeer.id,bundles:[foreignScope]}});
  await assert.rejects(receiver.engine.enrollSharedPlugins(repository),/已跟随另一台/);
  await receiver.engine.updateConfig({pluginSync:{sourcePeerId:'',bundles:[]}});
  const result=await receiver.engine.enrollSharedPlugins(`https://github.com/${repository}`);
  assert.deepEqual(result.bundles,[bundle]);
  assert.equal(result.source,'publisher');
  assert.equal(result.plugins.results[0].status,'applied',JSON.stringify(result.plugins));
  assert.equal(result.skills.pulled,1);
  assert.equal(await fs.readFile(path.join(receiver.home,'skills','fixture','SKILL.md'),'utf8'),skill);
  assert.deepEqual(nativeActions,[bundle]);
  const state=await receiver.engine.getState();
  assert.deepEqual(state.config.pluginSync,{sourcePeerId:peer.id,bundles:[bundle],syncVersions:true});
  assert.equal(state.config.scopes.sessions,false);
  assert.equal(state.config.scopes.models,false);
  assert.equal(receiver.rows.get(unrelated).enabled,true);

  await source.engine.updateConfig({pluginSync:{sourcePeerId:'',bundles:[bundle,newBundle]}});
  const ordinary=await receiver.engine.syncPeer(peer.id,{scope:'plugins'});
  assert.equal(ordinary.pluginResults.find(row=>row.name===newBundle).reason,'not-allowlisted');
  assert.deepEqual(nativeActions,[bundle],'subsequent polls cannot approve names added later');
});
