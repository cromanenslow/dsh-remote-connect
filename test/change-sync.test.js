import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile, appendFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSyncEngine } from '../lib/sync-engine.js';
import { createChangeSync } from '../lib/change-sync.js';
import { projectKey } from '../lib/paths.js';
import { importSessionTransferPayload, readSessionTransferPayload, scanLocalSessions } from '../lib/sessions-sync.js';

async function temp(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(path.join(parent, 'dsh-change-test-'));
  t.after(async () => {
    assert.equal(await realpath(root), root);
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-change-test-[a-zA-Z0-9]+$/);
    await rm(root, {recursive:true, maxRetries:3});
  });
  return root;
}
const event = (time, text) => JSON.stringify({ type:'turn/end', time, data:{text} }) + '\n';
async function createLog(home, id, text = 'first') {
  const cwd = path.join(home, 'project');
  const dir = path.join(home,'sessions',projectKey(cwd),id);
  await mkdir(dir, {recursive:true});
  await mkdir(cwd, {recursive:true});
  const file = path.join(dir,'session.v4.jsonl');
  await writeFile(file, JSON.stringify({type:'session',version:4,id,cwd,createdAt:1})+'\n'+event(1,text));
  return file;
}
const entry = async (home, id = 's') => (await scanLocalSessions({dshHome:home, onlyId:id})).sessions[0];
async function until(fn) {
  const end = Date.now()+5000;
  do { if (await fn()) return; await wait(15); } while (Date.now()<end);
  assert.fail('Timed out waiting for change sync');
}

test('a verified suffix resumes across workspace roots; tampering, stale or absent bases and unnegotiated deltas never write', async t => {
  const root = await temp(t), a = path.join(root,'a'), b = path.join(root,'b');
  const random = randomBytes(180000).toString('hex');
  const file = await createLog(a,'s',random), target = await createLog(b,'s',random);
  const base = await entry(b);
  await appendFile(file,event(2,'second'));
  const source = await entry(a), full = await readSessionTransferPayload(source);
  const change = await readSessionTransferPayload(source,{base});
  assert.ok(change.dataBase64.length * 100 < full.dataBase64.length);
  assert.equal(change.delta.eventCount,1);
  const options = {dshHome:b,allowDelta:true};
  const initial = await readFile(target);
  await assert.rejects(importSessionTransferPayload(change,{dshHome:b}),/delta/);
  await assert.rejects(importSessionTransferPayload(change,{...options,dshHome:path.join(root,'empty')}),/基线/);
  await assert.rejects(importSessionTransferPayload({...change,contentHash:'0'.repeat(64)},options),/integrity/);
  await assert.rejects(importSessionTransferPayload({...change,eventCount:9},options),/delta/);
  await assert.rejects(importSessionTransferPayload({...change,delta:{...change.delta,eventCount:-1}},options),/delta/);
  assert.equal((await importSessionTransferPayload(change,{...options,agents:{get:async()=>({})}})).status,'skipped-active');
  assert.deepEqual(await readFile(target),initial);
  assert.equal((await importSessionTransferPayload(change,options)).status,'updated');
  assert.equal((await entry(b)).contentHash,source.contentHash);
  assert.equal((await entry(b)).cwd,path.join(b,'project'));
  await assert.rejects(importSessionTransferPayload(change,options),/基线/);
  const c = path.join(root,'c');
  await createLog(c,'s','unrelated');
  assert.equal((await readSessionTransferPayload(source,{base:await entry(c)})).delta,undefined);
});

test('four loopback devices: one stalled peer, two immediate deliveries, next edits coalesce; negotiated and legacy wire formats', async t => {
  const root = await temp(t), names = ['mac1','mac2','mac3','win'];
  const reservations = names.map(()=>createServer());
  const ports = await Promise.all(reservations.map(async server=>{
    server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port;
  }));
  const peers = names.slice(1).map((id,i)=>({id,deviceId:id,name:id,url:`http://127.0.0.1:${ports[i+1]}`,enabled:true}));
  const engines=[], home = name => path.join(root,name), ctx = new EventEmitter();
  const file = await createLog(home('mac1'),'s');
  await createLog(home('mac1'),'untouched');
  for (const [index,name] of names.entries()) {
    const dir=path.join(home(name),'state','dsh-cross-sync');
    await mkdir(dir,{recursive:true});
    const config={deviceId:name,deviceName:name,serverEnabled:index!==0,listenHost:'127.0.0.1',listenPort:ports[index],discoveryPort:ports[index],
      scopes:{sessions:true,skills:false,models:false,plugins:false},autoSyncEnabled:index===0,autoSyncIntervalMinutes:1440,
      peers:index?[]:peers,authorizedClients:index?[{id:'sender',name:'mac1',deviceId:'mac1'}]:[]};
    const secrets={serverToken:'fixture',clientTokens:{sender:'fixture-pair'},peerTokens:Object.fromEntries(peers.map(p=>[p.id,'fixture-pair']))};
    await writeFile(path.join(dir,'config.json'),JSON.stringify(config));
    await writeFile(path.join(dir,'secrets.json'),JSON.stringify(secrets));
    const saved=process.env.DSH_HOME;
    try {
      process.env.DSH_HOME=home(name);
      engines.push(createSyncEngine(index?{}:ctx, {mailPlatform:name==='win'?'win32':'darwin',changeDelayMs:35,tunnelStatus:async()=>({})}));
    } finally { if (saved===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME=saved; }
  }
  await Promise.all(reservations.map(s=>new Promise(resolve=>s.close(resolve))));
  let release;
  const gate=new Promise(r=>{release=r;});
  t.after(()=>{release();for(const engine of engines) engine.dispose();});
  await Promise.all(engines.map(e=>e.start()));
  const send=globalThis.fetch, sent=[], queries=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const u=new URL(url), who=peers.find(p=>p.url===u.origin)?.name;
    assert.ok(who);
    if (u.pathname.endsWith('/manifest')) queries.push([who,u.searchParams.getAll('id')]);
    if (u.pathname.includes('/session/')) {
      const {session}=JSON.parse(init.body);
      sent.push([who,session.id,session.eventCount,session.delta?.eventCount]);
      if (who==='mac2' && session.eventCount===1) await gate;
    }
    const res=await send(url,init);
    if (who==='mac3' && u.pathname.endsWith('/hello')) {
      const reply=await res.json(); delete reply.capabilities.sessionDelta;
      return Response.json(reply);
    }
    return res;
  });
  const notify=()=>ctx.emit('session/event',{id:'s'},{type:'turn/end'});
  for (let i=0;i<8;i++) notify();
  await until(async()=>sent.length===3 && (await entry(home('win')))?.eventCount===1 && (await entry(home('mac3')))?.eventCount===1);
  assert.equal(await entry(home('mac2')),undefined);
  assert.equal((await engines[0].getState()).syncing.active,true);
  await appendFile(file,event(2,'more')); notify();
  await appendFile(file,event(3,'again')); notify();
  await until(async()=>sent.length===5 && (await entry(home('win')))?.eventCount===3);
  assert.equal(sent.filter(x=>x[0]==='mac2').length,1);
  release();
  await until(async()=>sent.length===6 && !(await engines[0].getState()).syncing.active);
  const hash=(await entry(home('mac1'))).contentHash;
  for(const name of names.slice(1)){
    assert.equal((await entry(home(name))).contentHash,hash);
    assert.equal(await entry(home(name),'untouched'),undefined);
    assert.deepEqual(sent.filter(x=>x[0]===name).map(x=>x.slice(1)),[['s',1,undefined],['s',3,name==='mac3'?undefined:1]]);
    assert.deepEqual(queries.filter(x=>x[0]===name).map(x=>x[1]),name==='mac3'?[[],[]]:[['s'],['s']]);
  }
  assert.equal((await engines[0].getState()).history.filter(x=>x.changedOnly).length,6);
  notify(); await engines[0].updateConfig({autoSyncEnabled:false}); notify();
  assert.equal(ctx.listenerCount('session/event'),0);
  await wait(75);
  assert.equal(queries.length,6);
});

test('real skill edits and relevant settings are grouped; no unrelated, secret or disabled scope events',async t=>{
  const home=await temp(t), dir=path.join(home,'skills','fixture');
  await mkdir(dir,{recursive:true});
  const ctx=new EventEmitter(),seen=[];
  const cfg={scopes:{skills:true,models:true,sessions:false,plugins:true},skillOptions:{},pluginSync:{sourcePeerId:''},
    peers:[{id:'target',enabled:true},{id:'disabled',enabled:false},{id:'restricted',enabled:true,receiverBootstrap:{}}]};
  const queue=createChangeSync({ctx,homes:[home],getConfig:()=>cfg,blocked:()=>false,applyingModels:()=>false,delay:40,
    execute:async(id,task)=>{assert.equal(id,'target');seen.push(...task.scopes);}});
  queue.start(); t.after(queue.stop);
  ctx.emit('session/event',{id:'s'},{type:'turn/end'});
  ctx.emit('settings/document-updated','unrelated');
  await writeFile(path.join(dir,'.env'),'ignored');
  await wait(120); assert.deepEqual(seen,[]);
  await writeFile(path.join(dir,'SKILL.md'),'change');
  ctx.emit('settings/document-updated','agent-default-model');
  ctx.emit('settings/document-updated','llm-pi-ai');
  ctx.emit('plugin-manager/changed',{});
  await until(()=>seen.includes('skills') && seen.includes('models') && seen.includes('plugins'));
  assert.equal(seen.filter(x=>x==='models').length,1);
  queue.stop(); assert.equal(ctx.listenerCount('settings/document-updated'),0);
});
