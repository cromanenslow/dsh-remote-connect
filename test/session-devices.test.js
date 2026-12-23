import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { createSessionDevices, sessionFacts } from '../lib/session-devices.js';
import { createSyncEngine } from '../lib/sync-engine.js';
import { projectKey } from '../lib/paths.js';
import { scanLocalSessions } from '../lib/sessions-sync.js';

const first = { type:'user/message', time:100, data:{id:'first',source:{kind:'user'},content:'never share this text in the index'} };
const last = { ...first, time:200, data:{...first.data,id:'second'} };
const turn = {type:'turn/start'};
const env = { type:'user/message', data:{ source:{ kind:'runtime-context',form:'snapshot',sections:[{name:'harness:source',text:'Current DeepSeek Harness implementation checkout: "/test/".'}] } } };
const facts = (...args) => sessionFacts({},args.map(o=>JSON.stringify(o)));
const stamp = createHash('sha256').update('/test').digest('hex');
function store(data, self='A', saved) {
  const getConfig = () => ({deviceId:self,deviceName:self,peers:['A','B','C'].map(deviceId=>({deviceId,name:deviceId})),authorizedClients:[]});
  const index = createSessionDevices({getConfig,load:async()=>saved,save:async value=>{saved=structuredClone(value);},
    scan:async()=>({ sessions:[{id:'s',facts:data}] }),signal:new AbortController().signal});
  return { ...index, dump:()=>saved, row:async()=> (await index.view()).rows.s };
}
test('only first-party runtime snapshots in the same turn match legacy messages', async()=>{
  const a=store(facts(turn,first,env,turn,last));
  await a.setLabel('A','Office',stamp);
  assert.equal((await a.row()).first,'A'); assert.equal((await a.row()).last,undefined);
  await assert.rejects(a.setLabel('B','Home',stamp));
  await assert.rejects(a.setLabel('X','not authorized'));
  assert.equal(facts(turn,{...first,data:{...first.data,content:env.data.source.sections}}).first.environment,undefined);
  assert.equal(facts(turn,env).first,undefined);
  assert.equal(sessionFacts({isSeeded:true},[JSON.stringify(first)]).first,undefined);
  assert.equal((await a.row()).firstHistorical,true);
  await a.local('s',last);assert.equal((await a.row()).last,'A');
  assert.equal(a.wire('s',facts(first,last)).first,undefined);
  assert.ok(!JSON.stringify(a.dump()).includes('never share'));
  const b=store(facts(turn,first,env,turn,last),'A',a.dump());await b.init();
  assert.deepEqual(await b.row(),await a.row());
});
test('do not confuse sender with creator; reject forged self, wrong event, stale author and unknown devices',async()=>{
  const data=facts(first,last), a=store(data);
  await a.received('s',data,'B',{first:{key:data.first.key,device:'A'},last:{key:data.first.key,device:'B'}});
  assert.equal((await a.row()).via,'B');assert.equal((await a.row()).first,undefined);assert.equal((await a.row()).last,undefined);
  await a.received('s',data,'X',{first:{key:data.first.key,device:'B'}});assert.equal((await a.row()).first,undefined);
  await a.received('s',data,'C',{first:{key:data.first.key,device:'B'},last:{key:data.last.key,device:'C'}});
  assert.equal((await a.row()).first,'B');assert.equal((await a.row()).last,'C');
  await a.received('s',data,'B',{first:{key:data.first.key,device:'C'}},true);
  assert.equal((await a.row()).first,'B');assert.equal((await a.row()).via,'C');
  const extended=facts(first,last,{...first,time:300});assert.equal(a.wire('s',extended).last,undefined);
  assert.equal(a.wire('s',extended).first.device,'B');
});
test('paired loopback transfer, remote continuation, exact manifest backfill and old protocol stay independent of log bytes',async t=>{
  const parent=await realpath(tmpdir()), root=await mkdtemp(path.join(parent,'dsh-devices-'));
  const a=path.join(root,'a'), b=path.join(root,'b'), engines=[];
  t.after(async()=>{for(const e of engines)e.dispose();assert.equal(await realpath(root),root);assert.equal(path.dirname(root),parent);assert.match(path.basename(root),/^dsh-devices-[\da-zA-Z]+$/);await rm(root,{recursive:true,maxRetries:3});});
  const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  for (const home of [a,b]) {
    const dir=path.join(home,'state','dsh-cross-sync');await mkdir(dir,{recursive:true});
    const deviceId=home===a?'A':'B';
    const conf={deviceId,deviceName:deviceId,serverEnabled:home===b,listenHost:'127.0.0.1',listenPort:port,discoveryPort:port,autoSyncEnabled:false,
      scopes:{sessions:true,skills:false,models:false,plugins:false},peers:home===a?[{id:'p',deviceId:'B',name:'B',url:`http://127.0.0.1:${port}`,enabled:true}]:[],
      authorizedClients:home===b?[{id:'sender',deviceId:'A',name:'A'}]:[]};
    await writeFile(path.join(dir,'config.json'),JSON.stringify(conf));
    await writeFile(path.join(dir,'secrets.json'),JSON.stringify({serverToken:'fixture',peerTokens:{p:'fixture-pair'},clientTokens:{sender:'fixture-pair'}}));
    const prev=process.env.DSH_HOME;
    try {process.env.DSH_HOME=home; engines.push(createSyncEngine({}, {tunnelStatus:async()=>({})}));}
    finally {if(prev===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=prev;}
  }
  const [A,B]=engines;await Promise.all(engines.map(e=>e.start()));
  const entry=async(home,id)=>(await scanLocalSessions({dshHome:home,onlyId:id})).sessions[0];
  async function log(home,id) {
    const cwd=path.join(home,'test'),dir=path.join(home,'sessions',projectKey(cwd),id);await mkdir(dir,{recursive:true});await mkdir(cwd,{recursive:true});
    const file=path.join(dir,'session.v4.jsonl.zstd');const bytes=Buffer.concat([{type:'session',version:4,cwd,id,createdAt:20},first].map(o=>zstdCompressSync(Buffer.from(JSON.stringify(o)+'\n'))));
    await writeFile(file,bytes);return {file,bytes};
  }
  const sync=async(dryRun=false)=>{const res=await A.syncPeer('p',{scope:'sessions',dryRun});assert.ok(res.ok,res.error);return res;};
  const {file,bytes}=await log(a,'s');await A.localMessage('s',first);await A.labelDevice({deviceId:'A',label:'Private name'});
  const send=globalThis.fetch;let old=false;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).hostname,'127.0.0.1');
    if(init?.body){assert.doesNotMatch(init.body,/Private name/);if(old)assert.doesNotMatch(init.body,/deviceTags/);}
    const response=await send(url,init);
    if(old && new URL(url).pathname.endsWith('/hello')){const info=await response.json();delete info.capabilities.sessionDevices;return Response.json(info);}
    return response;
  });
  await sync();assert.deepEqual(await readFile(file),bytes);
  const one=(await B.sessionDevices()).rows.s;assert.equal(one.first,'A');assert.equal(one.last,'A');assert.equal(one.via,'A');
  const other=await entry(b,'s');await appendFile(other.filePath,zstdCompressSync(Buffer.from(JSON.stringify(last)+'\n')));await B.localMessage('s',last);
  await sync();const two=(await A.sessionDevices()).rows.s;assert.equal(two.first,'A');assert.equal(two.last,'B');assert.equal(two.via,'B');
  assert.equal((await entry(a,'s')).contentHash,(await entry(b,'s')).contentHash);
  await log(a,'old');await A.localMessage('old',first);old=true;await sync();
  const legacy=(await B.sessionDevices()).rows.old;assert.equal(legacy.first,undefined);assert.equal(legacy.last,undefined);assert.equal(legacy.via,'A');
  old=false;await log(a,'m');await log(b,'m');await B.localMessage('m',first);
  await sync(true);assert.equal((await A.sessionDevices()).rows.m?.first,undefined);
  await sync();const same=(await A.sessionDevices()).rows.m;assert.equal(same.first,'B');assert.equal(same.via,undefined);
});
