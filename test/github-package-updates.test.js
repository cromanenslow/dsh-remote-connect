import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { announceLiveRevision } from '../lib/update-install.js';
import { createUpdateChannel, githubUpdateCredentialKey, normalizeUpdateConfig } from '../lib/update-channel.js';

const here = fileURLToPath(new URL('../', import.meta.url));
const repository = 'fixture/dsh-cross-sync';
const writeToken = `github_pat_${'W'.repeat(40)}`, readToken = `github_pat_${'R'.repeat(40)}`;
const manifest = async dir => JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));

async function githubUpgrade(t, previous) {
  const from=previous?'1.7.0':'1.3.0', to=previous?'1.7.1':'1.3.1';
  const reader=previous?(await import(pathToFileURL(path.resolve(previous,'lib/update-channel.js')))).createUpdateChannel:createUpdateChannel;
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'dsh-github-channel-'));
  let forget;
  t.after(async () => {
    forget?.();
    assert.equal(path.dirname(root), temp);
    assert.match(path.basename(root), /^dsh-github-channel-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, 'publisher'), target = path.join(root, 'follower');
  const publishState = path.join(root, 'publisher-state'), followState = path.join(root, 'follower-state');
  await Promise.all([publishState,followState].map(dir=>fs.mkdir(dir)));
  for (const dir of [source,target]) {
    await fs.mkdir(dir);
    for (const name of ['index.js','client.js','package.json','README.md','cordis.patch.yml','icon.svg','lib','locale']) await fs.cp(path.join(previous && dir===target?previous:here,name),path.join(dir,name),{recursive:true});
  }
  if(!previous){
    await fs.writeFile(path.join(source,'package.json'),JSON.stringify({...await manifest(source),version:to}));
    await fs.writeFile(path.join(target,'package.json'),JSON.stringify({...await manifest(target),version:from}));
  }
  assert.equal((await manifest(source)).version,to);assert.equal((await manifest(target)).version,from);

  const requests = [];
  let draft, asset, signedBytes;
  const json = (data,status=200) => new Response(JSON.stringify(data),{status});
  const request = async (raw,options) => {
    const url=new URL(raw), method=options.method, token=options.headers.Authorization;
    requests.push({host:url.host,method,reader:token===`Bearer ${readToken}`});
    assert.ok(['api.github.com','uploads.github.com'].includes(url.host));
    assert.ok(url.pathname.startsWith(`/repos/${repository}`));
    assert.ok([`Bearer ${writeToken}`,`Bearer ${readToken}`].includes(token));
    if(method!=='GET') assert.equal(token,`Bearer ${writeToken}`);
    const suffix=url.pathname.slice(`/repos/${repository}`.length);
    if(suffix==='') return json({private:true,visibility:'private',full_name:repository});
    if(suffix==='/immutable-releases') return json({enabled:true,enforced_by_owner:false});
    if(suffix==='/releases'&&method==='GET') return json(draft?[draft]:[]);
    if(suffix==='/releases'&&method==='POST') {
      const body=JSON.parse(options.body);
      assert.deepEqual([body.tag_name,body.draft],[`v${to}`,true]);
      draft={id:1,tag_name:body.tag_name,draft:true};return json(draft,201);
    }
    if(suffix==='/releases/1'&&method==='GET') return json({...draft,assets:asset?[asset]:[]});
    if(suffix==='/releases/1'&&method==='PATCH') {
      assert.ok(asset);assert.equal(JSON.parse(options.body).draft,false);draft.draft=false;return json(draft);
    }
    if(suffix==='/releases/1/assets'&&method==='GET') return json(asset?[asset]:[]);
    if(suffix==='/releases/1/assets'&&method==='POST') {
      assert.equal(url.host,'uploads.github.com');
      signedBytes=Buffer.from(options.body);const envelope=JSON.parse(signedBytes);
      assert.equal(envelope.manifest.name,'@local/dsh-cross-sync');
      assert.equal(envelope.manifest.version,to);
      if(previous)assert.equal(envelope.manifest.engines.dsh,'^0.2.3-alpha.3');
      assert.ok(!envelope.manifest.entries.some(x=>/credential|token|state\/|session.*jsonl|\.env/.test(x.path)));
      assert.ok(!signedBytes.includes(writeToken)&&!signedBytes.includes(readToken));
      asset={id:9,state:'uploaded',size:signedBytes.length,name:'dsh-cross-sync-signed.json'};return json(asset,201);
    }
    if(suffix==='/releases/assets/9') return new Response(signedBytes);
    assert.fail(`Unexpected operation ${method} ${suffix}`);
  };
  const pub=normalizeUpdateConfig({mode:'publish',transport:'github',repository});
  const stop=new AbortController();
  const channel=createUpdateChannel({dir:publishState,packageDir:source,getConfig:()=>pub,getRunningVersion:()=> to,
    getGithubToken:async (_repo,role)=> {assert.equal(role,'publish');return writeToken;},githubRequest:request,signal:stop.signal});
  const published=await channel.check();
  assert.equal(published.phase,'published',JSON.stringify(published));
  assert.equal(draft.draft,false);
  stop.abort(); // This process no longer provides releases to the follower.
  assert.equal(channel.offer(from).release,null);
  const follow=normalizeUpdateConfig({mode:'follow',transport:'github',repository,publicKey:published.publicKey});
  assert.notEqual(githubUpdateCredentialKey(repository,'publish'),githubUpdateCredentialKey(repository,'follow'));
  assert.match(githubUpdateCredentialKey('Owner/repo.with_dots', 'follow').replace(/^.*\//,''), /^[a-z][a-z0-9-]*$/);
  let liveVersion=from;
  forget=announceLiveRevision(target,liveVersion);
  const hmr={runExclusive:async fn=>fn(),async reconcileProfile(){liveVersion=(await manifest(target)).version;forget?.();forget=announceLiveRevision(target,liveVersion);return {pending:[],warnings:[]};}};
  const follower=reader({dir:followState,packageDir:target,getConfig:()=>follow,getRunningVersion:()=>liveVersion,getRuntimeVersion:async()=> '0.2.3-alpha.4',
    getHmr:()=>hmr,getGithubToken:async (_repo,role)=>{assert.equal(role,'follow');return readToken;},githubRequest:request,
    getPeers:()=>assert.fail('No paired peer or live publisher required for GitHub downloads')});
  const applied=await follower.check();
  assert.equal(applied.phase,'applied',JSON.stringify(applied));
  assert.equal(liveVersion,to);
  if(previous){
    assert.equal((await manifest(target)).engines.dsh,'^0.2.3-alpha.3');
    for(const {path:filename} of JSON.parse(signedBytes).manifest.entries)if(filename!=='package.json')
      assert.deepEqual(await fs.readFile(path.join(target,filename)),await fs.readFile(path.join(source,filename)));
  }
  assert.equal((await follower.check()).phase,'current');
  assert.ok(requests.filter(x=>x.reader).length>0);
  assert.ok(requests.filter(x=>x.reader).every(x=>x.method==='GET'));
}
test('GitHub holds only signed releases; a reader updates after the publisher has shut down', t=>githubUpgrade(t));
test('stock 1.7.0 reader installs the 1.7.1 bridge via the GitHub transport', {skip:!process.env.DSH_PREVIOUS_BUNDLE}, t=>githubUpgrade(t,process.env.DSH_PREVIOUS_BUNDLE));
