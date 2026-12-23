// Native 1.6 -> current release / same-human-turn regression. Supply the archived,
// unmodified npm pack via DSH_LEGACY_MAIL_TGZ, or put it beside the checkout at
// ../local-dsh-cross-sync-1.6.0.tgz. No download or on-machine profile fallback.
// DSH_INSTALL_DIR=<installed CLI> node --expose-internals --test test/legacy-mail-setup-update.test.js
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createSignedRelease, generateReleaseKeyPair } from '../lib/update-release.js';
import { SETUP_GUIDE } from '../lib/mail-tools.js';

const oldSha = '0cfa84a236f1ae534e0dd7bf3eb684f606a0b877c14c7fa41505f6ac07c4ec1e';
const oldArchive = process.env.DSH_LEGACY_MAIL_TGZ || fileURLToPath(new URL('../../local-dsh-cross-sync-1.6.0.tgz', import.meta.url));
const source = fileURLToPath(new URL('../', import.meta.url));
const bundle = '@local/dsh-cross-sync', mail = 'dsh_session_mail';
const text = m => m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n');
const json = (p, data) => fs.writeFile(p,JSON.stringify(data));

async function fixture({root,installDir,follow}) {
  const home = path.join(root,'home'), dir = path.join(home,'profiles','isolated');
  assert.equal(process.env.DSH_HOME,home); assert.equal(process.env.HOME,home);
  const linked = path.join(root,'follower'), state = path.join(home,'state','dsh-cross-sync');
  const pkg = path.join(linked,'package.json'), installAnchor = path.join(installDir,'package.json');
  const cwd = path.join(home,'workspace');
  for(const p of [linked,state,cwd,path.join(dir,'node_modules','@local'),path.join(root,'node_modules')]) await fs.mkdir(p,{recursive:true});
  const archive = await fs.readFile(workerData.archive);
  assert.equal(createHash('sha256').update(archive).digest('hex'),oldSha,'requires the genuine 1.6.0 regression fixture');
  const fixedArchive = path.join(root,'old.tgz'); await fs.writeFile(fixedArchive,archive);
  await promisify(execFile)('tar',['-xzf',fixedArchive,'-C',linked,'--strip-components','1']);
  assert.equal(JSON.parse(await fs.readFile(pkg,'utf8')).version,'1.6.0');
  const linkType = process.platform==='win32'?'junction':'dir';
  await fs.symlink(linked,path.join(dir,'node_modules',bundle),linkType);
  await fs.symlink(path.join(installDir,'node_modules','@deepseek-ai'),path.join(root,'node_modules','@deepseek-ai'),linkType);
  const config = path.join(dir,'cordis.yml'), patchPath = path.join(dir,'cordis.patch.yml');
  await fs.writeFile(config,'[]\n');
  await fs.writeFile(patchPath,"- insert:\n    - id: timer\n      name: '@deepseek-ai/cordis-plugin-timer'\n    - id: hmr\n      name: '@deepseek-ai/dsh-hmr'\n      config: { root: [] }\n");
  await json(path.join(dir,'package.json'),{private:true,dependencies:{[bundle]:'link:../../../follower'},dsh:{profile:{bundles:[bundle]}}});
  const { publicKey,privateKey } = generateReleaseKeyPair();
  let release;
  if (follow) {
    const candidate=path.join(root,'candidate');await fs.mkdir(candidate);
    for(const item of ['package.json','cordis.patch.yml','index.js','client.js','README.md','icon.svg','lib','locale'])
      await fs.cp(path.join(source,item),path.join(candidate,item),{recursive:true});
    const manifestPath=path.join(candidate,'package.json'), manifest=JSON.parse(await fs.readFile(manifestPath,'utf8'));
    // Pre-release dogfood must never bump a live publisher or change source bytes.
    // Once 1.7 ships, sign the exact copied files, including the real manifest.
    if(manifest.version==='1.6.0')await json(manifestPath,{...manifest,version:'1.7.0'});
    release=await createSignedRelease({packageDir:candidate,privateKey,bridge023:manifest.version==='1.7.1' && manifest.engines.dsh.includes(' || ')});
    assert.ok(/^1\.7\./.test(release.manifest.version),'run against the intended 1.7.x release');
  }
  const peer = 'publisher', peerOrigin = 'http://127.0.0.1:41419';
  const data = { deviceId:'test-follower',serverEnabled:false,autoSyncEnabled:false,keepAwake:false,
    scopes:{sessions:false,skills:false,models:false,plugins:false},
    peers:[{id:peer,deviceId:peer,enabled:true,url:peerOrigin,name:peer}],
    packageUpdates: follow?{mode:'follow',sourcePeerId:peer,publicKey}:{mode:'off'} };
  await json(path.join(state,'config.json'),data);
  const token = `dshs_${randomUUID().replaceAll('-','')}`;
  await json(path.join(state,'secrets.json'),{peerTokens:{[peer]:token},clientTokens:{},serverToken:`dshs_${randomUUID().replaceAll('-','')}`});
  // This is the only transport. No actual socket, credential provider, peer,
  // GitHub or Tailscale is used. The 1.6 startup timer and verifier are real.
  const requested=[], oldStep=Promise.withResolvers();
  globalThis.fetch = async (input,init) => {
    const u = new URL(input); requested.push([u.pathname,u.searchParams.get('version')]);
    assert.ok(follow); assert.equal(u.origin,peerOrigin); assert.equal(init.headers.authorization,`Bearer ${token}`);
    if (u.pathname==='/sync/v1/hello') return Response.json({ok:true,protocol:1,scopes:{},deviceId:peer,capabilities:{signedUpdates:true}});
    assert.equal(u.pathname,'/sync/v1/signed-release');
    if (u.searchParams.get('version')!=='1.6.0') return Response.json({ok:true,release:null});
    await oldStep.promise; // release after the actual first native wait is logged
    return Response.json({ok:true,release});
  };
  const req = createRequire(installAnchor), native = id => import(pathToFileURL(req.resolve(`@deepseek-ai/${id}`)).href);
  const {boot,PluginPackages,createRuntimeResolution,readProfilePatches,loadProfileDirectory} = await native('dsh-app-boot');
  const profile = loadProfileDirectory('dsh',dir,installAnchor), resolution = await createRuntimeResolution({installAnchor,home,profile});
  const meta={cwd,dir,home,installAnchor,name:'isolated',overlayPaths:[],patchPath,startedBundles:[bundle],telemetryDisabledEnv:'1'};
  const callbacks = new Set(), route = {provider:'fixture-model',model:'native-step-test'};
  let ctx;
  try {
    ctx = await boot('dsh',config,readProfilePatches('dsh',meta,profile),async host=>{
      host.provide('profileContext',meta);
      host.provide('appReady',{onReady(fn){callbacks.add(fn);return ()=>callbacks.delete(fn);}});
      host.provide('webServer',{register(){return ()=>{};}}); // no Web listener
      host.provide('fileUploads',{registerAgentResolver(){return ()=>{};},bindPrompt(_a,receipts){assert.deepEqual([...receipts],[]);return {commit(){},[Symbol.dispose](){}};}});
      host.provide('subagents',{namesOf(){return {self:'lead'};}}); // wait_agent does not access children
      await host.plugin(PluginPackages,{resolution});
      for (const [name,cfg] of [
        ['session-projection'],['session-store'],['session-persistence-jsonl',{root:path.join(home,'sessions')}],
        ['session-data-persisted'],['storage'],['storage-json',{root:path.join(home,'storages')}],['storage-domain',{backend:'json'}],
        ['workspace'],['session-query'],['llm'],['agent-default-model',route],['system-prompt'],['tools'],['tool-registry-native'],
        ['agent'],['user-approval',{policy:'ask'}],['agent-loop'],['attachment-local',{dshHome:home}],['typert-registry'],
        ['api-remote-access'],['api-gateway'],['api-session-controller'],['tool-subagent-control',{interrupt:false}],['time-context',{refreshIntervalMs:0}],
      ]) {const mod=await native(`dsh-${name}`);await host.plugin(mod.default||mod,cfg||{});}
    });
    for(const cb of callbacks)cb();
    const oldDef = ctx.tools.get(mail);
    assert.ok(oldDef); assert.ok(!oldDef.parameters.properties.action.enum.includes('setup'));
    const row = ()=> [...ctx.loader.entries()].find(e=>e.options.id==='dsh-cross-sync');
    const oldUid = row().fiber.uid;
    const code=randomUUID().replaceAll('-',''), role=process.platform==='win32'?'windows':'mac';
    const prompt=`会话直连自检 ${role==='windows'?'Windows':'Mac'} ${code}\n${SETUP_GUIDE}`;
    const {LlmAdapter}=await native('dsh-llm');
    const steps=[];
    class OfflineModel extends LlmAdapter {
      async *stream({messages,tools}) {
        const hasSetup=tools.find(d=>d.name===mail)?.parameters.properties.action.enum.includes('setup');
        steps.push(hasSetup);
        assert.ok(messages.some(m=>m.role==='user'&&text(m)===prompt),'original owner prompt must remain available');
        let call;
        if(steps.length===1) {assert.equal(hasSetup,false);call=['wait_agent',{timeout_ms:10000}];}
        else if(steps.length===2 && follow) {assert.equal(hasSetup,true);call=[mail,{action:'setup',role,code}];}
        const block=call?{type:'tool-call',id:randomUUID(),name:call[0],arguments:JSON.stringify(call[1])}:{type:'text',text:'未建立会话连接。'};
        yield {type:'block-start',index:0,blockType:block.type}; yield {type:'block-end',index:0,block};
        yield {type:'finish',reason:{kind:call?'tool-calls':'stop'}};
      }
    }
    ctx.llm.registerAdapter([route.provider],new OfflineModel());
    const sessionId='existing-local-session', requestId=randomUUID(), end=Promise.withResolvers();
    ctx.on('session/event',(s,e)=>{
      if(s.id!==sessionId)return;
      if(e.type==='tool/call'&&e.data.name==='wait_agent')oldStep.resolve();
      if(e.type==='turn/end')end.resolve(e);
    });
    assert.equal((await ctx.sessionController.create({sessionId,cwd})).sessionId,sessionId);
    const res=await ctx.sessionController.prompt({sessionId,requestId,clientTimeZone:'Asia/Shanghai',mode:'queue',content:[{type:'text',text:prompt}]},AbortSignal.timeout(5000));
    assert.equal(res.accepted,true);
    const finished=await end.promise;
    const events=await ctx.sessions.get(sessionId).readEvents();
    assert.equal(finished.data.reason.kind,'completed',JSON.stringify(events.slice(-6)));
    assert.deepEqual(events.filter(e=>e.type==='user/message'&&e.data.source.kind==='user').map(e=>[e.data.source.rpcId,text(e.data)]),[[requestId,prompt]]);
    assert.ok(events.some(e=>e.type==='user/message'&&e.data.source.kind==='time-context'&&e.data.source.form==='snapshot'),'ordinary native Web clock notice accompanied the human');
    assert.equal(events.filter(e=>e.type==='turn/start').length,1);
    assert.equal(events.filter(e=>e.type==='turn/end').length,1);
    assert.ok(!events.some(e=>e.type==='approval/asked'));
    const actions=events.filter(e=>e.type==='tool/call').map(e=>e.data.name);
    assert.deepEqual(actions,follow?['wait_agent',mail]:['wait_agent']);
    const results=events.filter(e=>e.type==='tool/result').map(e=>e.data.message);
    assert.ok(!results[0].isError);assert.deepEqual(JSON.parse(text(results[0])),{timedOut:true});
    assert.deepEqual(steps,follow?[false,true,true]:[false,false]);
    const disk=JSON.parse(await fs.readFile(pkg,'utf8'));
    if(follow){
      assert.notEqual(row().fiber.uid,oldUid);assert.notEqual(ctx.tools.get(mail),oldDef);
      assert.equal(disk.version,release.manifest.version);
      assert.ok(requested.some(([p,v])=>p.endsWith('/signed-release')&&v==='1.6.0'));
      const result=results.at(-1);
      assert.ok(!result.isError,text(result));
      // A trust relationship for releases is NOT a grant for mail to a Session.
      const outcome=JSON.parse(text(result));
      assert.equal(outcome.status,['win32','darwin'].includes(process.platform)?'mail_unpaired':'mail_platform_mismatch');
      assert.equal(outcome.ok,false);
    }else{
      assert.equal(disk.version,'1.6.0');assert.equal(row().fiber.uid,oldUid);assert.deepEqual(requested,[]);
    }
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(state,'config.json'),'utf8')),data,'no implicit enrollment or extra scope');
  } finally {oldStep.resolve(); await ctx?.fiber.dispose();}
}

if(!isMainThread) {
  await fixture(workerData);parentPort.postMessage('passed');
} else for(const follow of [true,false]) test(`legacy owner prompt: ${follow?'a signed follower reloads during its native wait and calls setup in the same turn':'no existing trust, no install, permission or message'}`,{
  timeout:55_000,skip:!process.env.DSH_LEGACY_MAIL_TGZ&&!existsSync(oldArchive)?'missing archived 1.6.0; set DSH_LEGACY_MAIL_TGZ':undefined,
},async t=>{
  const installDir=process.env.DSH_INSTALL_DIR;assert.ok(installDir,'set DSH_INSTALL_DIR to the installed CLI directory');
  const tmp=await fs.realpath(tmpdir()),root=await fs.mkdtemp(path.join(tmp,'dsh-legacy-mail-'));
  const home=path.join(root,'home');
  const inherited=Object.fromEntries(['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const worker=new Worker(new URL(import.meta.url),{workerData:{root,installDir,follow,archive:path.resolve(oldArchive)},env:{...inherited,HOME:home,USERPROFILE:home,DSH_HOME:home,AGENTS_HOME:path.join(home,'agents'),DSH_INSTALL_DIR:installDir,DSH_TELEMETRY_DISABLED:'1'}});
  t.after(async()=>{await worker.terminate();assert.equal(path.dirname(root),tmp);assert.match(path.basename(root),/^dsh-legacy-mail-[\w-]+$/);await fs.rm(root,{recursive:true,force:true,maxRetries:3});});
  await new Promise((ok,fail)=>{worker.on('error',fail);worker.on('exit',c=>fail(new Error(`fixture worker exited before confirmation (${c})`)));worker.once('message',m=>{try{assert.equal(m,'passed');ok();}catch(e){fail(e);}});});
});
