import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { createSyncEngine } from '../lib/sync-engine.js';
import { createSessionDevices, sessionFacts, signDisplay } from '../lib/session-devices.js';
import { projectKey } from '../lib/paths.js';
import { generateReleaseKeyPair } from '../lib/update-release.js';
import { scanLocalSessions } from '../lib/sessions-sync.js';

const who = id => ({type:'user/message',time:10+id.charCodeAt(0),data:{id,source:{kind:'user'},content:'private body'}});
const context = {type:'user/message',data:{source:{kind:'runtime-context',form:'snapshot',sections:[{name:'harness:source',text:'Current DeepSeek Harness implementation checkout: "/fixture/".'}]}}};
const legacy = [who('first'),context];
const env = createHash('sha256').update('/fixture').digest('hex');
const scopes = {sessions:true,models:false,skills:false,plugins:false};
const json = (file,obj)=>fs.writeFile(file,JSON.stringify(obj),{mode:0o600});
const endpoint = deviceId=>({id:`peer-${deviceId}`,name:`private-${deviceId}`,enabled:true,deviceId});
const config = (deviceId,others,packageUpdates) => ({deviceId,deviceName:`private-${deviceId}`,scopes:{...scopes},packageUpdates,
  peers:others.map(endpoint),authorizedClients:others.map(endpoint),autoSyncEnabled:false});

test('signed directory matches actual events; private labels, environment IDs, permission and UI receipts remain separate',async()=>{
  const pair=generateReleaseKeyPair();
  const publisher=config('A',['B','C','D'],{mode:'publish'});
  const receiver=config('B',['A'],{mode:'follow',publicKey:pair.publicKey});
  function make(settings,events,store={}) {
    return createSessionDevices({getConfig:()=>settings,signal:new AbortController().signal,load:()=>store.saved,save:d=>{store.saved=structuredClone(d);},
      scan:async()=>({sessions:[{id:'sensitive-chat-id',facts:sessionFacts({},events.map(e=>JSON.stringify(e)))}]})});
  }
  const disk={}, A=make(publisher,legacy), B=make(receiver,legacy,disk);
  await A.setLabel('D','Secret alias'); await A.setLabel('C','Garage',env,true);await A.setLabel('A','Office',undefined,true);
  assert.equal(await A.packet('B'),undefined);
  await A.setLabel('B','Studio',undefined,true);
  const packet=await A.packet('B'),sig=signDisplay(packet,pair.privateKey);
  assert.doesNotMatch(JSON.stringify(packet),/private|Secret alias|fixture|sensitive-chat-id|environment/);
  assert.ok(!JSON.stringify(packet).includes(env));
  assert.equal(await B.ingest('A',packet,signDisplay(packet,generateReleaseKeyPair().privateKey)),false);
  assert.equal(await B.ingest('A',{...packet,markers:[]},sig),false);
  assert.equal(await B.ingest('C',packet,sig),false);
  const stale={...packet,issuedAt:1};assert.equal(await B.ingest('A',stale,signDisplay(stale,pair.privateKey)),false);
  receiver.scopes.sessions=false;assert.equal(await B.ingest('A',packet,sig),false);receiver.scopes.sessions=true;
  receiver.peers[0].enabled=false;assert.equal(await B.ingest('A',packet,sig),false);receiver.peers[0].enabled=true;
  receiver.authorizedClients[0].bootstrap={};assert.equal(await B.ingest('A',packet,sig),false);delete receiver.authorizedClients[0].bootstrap;
  assert.equal(await B.ingest('A',packet,sig),true);
  const row=async x=>(await x.view()).rows['sensitive-chat-id'];
  assert.equal((await row(B)).first,'C');assert.equal((await row(B)).firstHistorical,true);
  assert.equal(B.wire('sensitive-chat-id',sessionFacts({},legacy.map(e=>JSON.stringify(e)))),undefined);
  assert.equal(receiver.peers.length,1);assert.equal(receiver.authorizedClients.length,1);
  await B.received('sensitive-chat-id',{},'C');assert.equal((await row(B)).via,undefined);
  const again=make(receiver,legacy,disk);await again.init();assert.equal((await row(again)).last,'C');
  const fork=make(receiver,[who('other'),context]);await fork.ingest('A',packet,sig);assert.equal((await row(fork)).first,undefined);
  const self=structuredClone(packet);self.markers[0][1].first.device='B';delete self.markers[0][1].first.historical;
  await B.ingest('A',self,signDisplay(self,pair.privateKey));assert.equal((await row(B)).first,'C');
  await B.local('sensitive-chat-id',legacy[0]);await B.ingest('A',packet,sig);assert.equal((await row(B)).last,'B');
  await B.setLabel('A','My own name');await B.ingest('A',packet,sig);assert.equal((await B.receipt('A')).namesMatch,false);
  receiver.scopes.sessions=false;assert.equal(await B.receipt('A'),undefined);assert.equal((await row(B)).first,undefined);
  await A.setLabel('B','Local change');assert.equal(await A.packet('B'),undefined);
});

test('four real loopback engines: historical backfill, continuation and turn-triggered star relay, no implicit link', {timeout:20000},async t=>{
  const parent=await fs.realpath(tmpdir()),root=await fs.mkdtemp(path.join(parent,'dsh-display-'));
  const ids=['A','B','C','D'], homes={},ports={},agents={},bus={},reserved=[],key=generateReleaseKeyPair();
  t.after(async()=>{
    for(const server of reserved)if(server.listening)server.close();
    for(const engine of Object.values(agents))engine.dispose();
    assert.equal(await fs.realpath(root),root);assert.equal(path.dirname(root),parent);assert.match(path.basename(root),/^dsh-display-\w+$/);
    await fs.rm(root,{recursive:true,maxRetries:3});
  });
  for(const id of ids){const s=createServer();reserved.push(s);s.listen(0,'127.0.0.1');await once(s,'listening');ports[id]=s.address().port;}
  await Promise.all(reserved.map(s=>new Promise(resolve=>s.close(resolve))));
  const events=new EventEmitter(),send=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');
    const display=u.pathname.endsWith('/device-display') && init.method==='POST';
    if(display)assert.doesNotMatch(init.body,/private-|fixture|private body|originalCwd|workspace|token|session-title|old-chat/);
    const reply=await send(url,init);
    if(display && reply.ok)events.emit('delivered',u.port);
    return reply;
  });
  for(const id of ids){
    const home=homes[id]=path.join(root,id),dir=path.join(home,'state','dsh-cross-sync');await fs.mkdir(dir,{recursive:true});
    const others=id==='A'?ids.slice(1):['A'];
    const cfg=config(id,others,id==='A'?{mode:'publish'}:id==='D'?{mode:'off'}:{mode:'follow',sourcePeerId:'peer-A',publicKey:key.publicKey});
    Object.assign(cfg,{listenHost:'127.0.0.1',listenPort:ports[id],discoveryPort:ports[id],tailscaleOnly:true,serverEnabled:true});
    for(const peer of cfg.peers)peer.url=`http://127.0.0.1:${ports[peer.deviceId]}`;
    await json(path.join(dir,'config.json'),cfg);
    await json(path.join(dir,'secrets.json'),{serverToken:`legacy-${id}`,peerTokens:Object.fromEntries(others.map(p=>[`peer-${p}`,`${id}-to-${p}`])),clientTokens:Object.fromEntries(others.map(p=>[`peer-${p}`,`${p}-to-${id}`]))});
    if(id==='A')await json(path.join(dir,'package-update-signing-key.json'),key);
    const old=process.env.DSH_HOME;bus[id]=new EventEmitter();
    try {process.env.DSH_HOME=home;agents[id]=createSyncEngine(bus[id],{changeDelayMs:15});}
    finally{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;}
  }
  const {A,B,C,D}=agents;
  const write=async(id,chat,content)=>{
    const home=homes[id],cwd=path.join(home,'project'),dir=path.join(home,'sessions',projectKey(cwd),chat);
    await fs.mkdir(dir,{recursive:true});await fs.mkdir(cwd,{recursive:true});
    const file=path.join(dir,'session.v4.jsonl.zstd');
    await fs.writeFile(file,Buffer.concat([{type:'session',version:4,id:chat,cwd,createdAt:3},...content].map(frame)));return file;
  };
  function frame(o){return zstdCompressSync(Buffer.from(JSON.stringify(o)+'\n'));}
  const chat=async(id,name)=>(await scanLocalSessions({dshHome:homes[id],onlyId:name})).sessions[0];
  for(const id of ids)await write(id,'old-chat',legacy);
  await Promise.all(ids.map(id=>agents[id].start()));
  const oldFile=(await chat('B','old-chat')).filePath,bytes=await fs.readFile(oldFile);
  for (const id of ids)await A.labelDevice({deviceId:id,label:`Site ${id}`,share:true,...(id==='A'&&{environment:env})});
  await A.syncPeer('peer-B',{scope:'sessions',dryRun:true});assert.equal((await B.sessionDevices()).devices.length,2);
  for(const id of ids.slice(1)){
    const sent=await A.sendDisplay(`peer-${id}`);assert.equal(sent.ok,true);assert.equal(sent.display.namesMatch,true);
    assert.equal(sent.display.fromSource,1);assert.equal(sent.display.sidebar,false);
    const data=await agents[id].sessionDevices();assert.equal(data.rows['old-chat'].firstHistorical,true);
    assert.deepEqual(data.devices.map(d=>d.label).sort(),ids.map(i=>`Site ${i}`));
  }
  assert.deepEqual(await fs.readFile(oldFile),bytes);
  B.noteRendered({revision:'wrong',device:'A'});assert.equal((await A.testPeer('peer-B')).display.rendered,false);
  B.noteRendered({revision:(await B.sessionDevices()).displayRevision,device:'A'});assert.equal((await A.testPeer('peer-B')).display.rendered,true);
  const first=who('one'),second=who('two');await write('B','live',[first]);await B.localMessage('live',first);
  await A.updateConfig({autoSyncEnabled:true});await B.updateConfig({autoSyncEnabled:true});
  const waitForDelivery=(recipients)=>new Promise(resolve=>{
    const pending=new Set(recipients.map(i=>String(ports[i])));
    const listen=port=>{pending.delete(port);if(!pending.size){events.off('delivered',listen);resolve();}};events.on('delivered',listen);
  });
  const firstDelivery=waitForDelivery(['C','D']);bus.B.emit('session/event',{id:'live'},{type:'turn/end'});await firstDelivery;
  for(const id of ids){const row=(await agents[id].sessionDevices()).rows.live;assert.equal(row.first,'B',id);assert.equal(row.last,'B',id);}
  await fs.appendFile((await chat('C','live')).filePath,frame(second));await C.localMessage('live',second);
  const secondDelivery=waitForDelivery(['B','D']);const res=await C.syncPeer('peer-A',{scope:'sessions'});assert.ok(res.ok,res.error);await secondDelivery;
  for(const id of ids){const row=(await agents[id].sessionDevices()).rows.live;assert.equal(row.first,'B',id);assert.equal(row.last,'C',id);}
  assert.equal((await D.sessionDevices()).rows.live.via,'A');
  assert.equal((await D.getState({trackModels:false})).peers.length,1);
});
