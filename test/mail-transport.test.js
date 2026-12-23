import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createMailTransport, mailOrigin, MAIL_WIRE_LIMIT } from '../lib/mail-transport.js';
import { createSyncEngine } from '../lib/sync-engine.js';

const addr='http://100.64.0.12:38420', url=addr+'/sync/v1/mail/exchange';
const readJson = async(stream,n)=>{
  let bytes=0, chunks=[];
  for await (const c of stream) {bytes+=c.length; if(bytes>n)throw Error('oversized');chunks.push(Buffer.from(c));}
  return JSON.parse(Buffer.concat(chunks));
};
const mockBox=()=>({out:[],received:[],calls:0,async outbound(){return this.out.slice(0,2);},async ack(_p,ids){this.out=this.out.filter(f=>!ids.includes(f.id));},
  async receive(_p,frames){this.calls++;this.received.push(...frames);return frames.map(f=>f.id);},async activePeers(){return [];}});
const req=(body,opts={})=>Object.assign(Readable.from([Buffer.from(body)]),{method:'POST',url:'/sync/v1/mail/exchange',headers:{'content-type':'application/json'},...opts});
function fixture(t) {
  const ctl=new AbortController(); t.after(()=>ctl.abort());
  const b=mockBox(), a=mockBox(), calls=[];
  const state={a:{generation:'a1',url:addr,outgoing:'directional-pair-secret'},b:{generation:'b1',incoming:'directional-pair-secret'},inbound:async()=>true,outbound:async()=>true};
  const common={readJson,signal:ctl.signal,devices:()=>[],inboundIdentity:(...x)=>state.inbound(...x),outboundIdentity:(...x)=>state.outbound(...x)};
  const receiver=createMailTransport({...common,self:()=>'b',grant:p=>p==='a'&&state.b,box:b});
  state.endpoint=async init=>new Response(JSON.stringify(await receiver.inbound(req(init.body))),{headers:{'content-type':'application/json'}});
  const sender=createMailTransport({...common,self:()=>'a',grant:p=>p==='b'&&state.a,box:a,fetcher:async(u,init)=>{assert.equal(u,url);assert.equal(init.redirect,'error');assert.equal(init.headers.authorization,undefined);calls.push(init);return state.endpoint(init);}});
  return {a,b,sender,receiver,calls,state};
}

test('only literal Tailscale origins are transport endpoints',()=>{
  assert.equal(mailOrigin(addr),addr);
  assert.equal(mailOrigin('https://[fd7a:115c:a1e0::22]:38420/'),'https://[fd7a:115c:a1e0::22]:38420');
  for(const x of ['http://127.0.0.1','http://100.128.0.0','http://[::ffff:127.0.0.1]','http://[::1]','http://192.168.1.10','http://169.254.169.254','http://100.64.0.12.example','http://user@100.64.0.12',addr+'/override',addr+'?dest=p','file:///tmp/mail']) assert.equal(mailOrigin(x),null,x);
});

test('one outgoing leg transports both ways; ACKs, redelivery, and busy backpressure',async t=>{
  const {a,b,sender,receiver,calls}=fixture(t);
  const f={id:randomUUID(),text:'sensitive question'},r={id:randomUUID(),text:'sensitive reply'};
  a.out.push(f);b.out.push(r);
  const receive=a.receive; a.receive=async()=>[];
  assert.deepEqual(await sender.refresh('b'),{ok:true,polled:true});
  assert.deepEqual(a.out,[]);assert.deepEqual(b.received,[f]);assert.deepEqual(b.out,[r]);assert.equal(calls.length,1);
  a.receive=receive;
  await sender.refresh('b');assert.deepEqual(a.received,[r]);assert.deepEqual(b.out,[r]);
  await sender.refresh('b');assert.deepEqual(b.out,[]);assert.deepEqual(a.received,[r]);
  assert.deepEqual(await receiver.refresh('a'),{ok:true,polled:false});
  for(const c of calls) for(const v of [f.text,r.text,f.id,r.id,'directional-pair-secret'])assert.ok(!c.body.includes(v));
});

test('rejects bearer, forged identities, ciphertext changes, browser contexts and replay before delivery',async t=>{
  const {b,sender,receiver,calls}=fixture(t);
  assert.equal((await sender.refresh('b')).ok,true);
  const raw=calls[0].body;
  const denyRequest=async(raw,opts)=>assert.rejects(receiver.inbound(req(raw,opts)),{statusCode:403});
  for (const headers of [{authorization:'Bearer readonly-bootstrap'},{authorization:'Bearer global-server-token'},{origin:'https://example.invalid'},{'sec-fetch-site':'cross-site'}])
    await denyRequest(raw,{headers:{'content-type':'application/json',...headers}});
  await denyRequest(raw); // authenticated but replayed
  for(const patch of [{from:'other'},{to:'a'},{at:Date.now()-3600000},{nonce:'11'.repeat(12)},{data:'fake'}, {url:'http://127.0.0.1'}])await denyRequest(JSON.stringify({...JSON.parse(raw),...patch}));
  await denyRequest('x'.repeat(MAIL_WIRE_LIMIT+1));await denyRequest(raw,{url:'/sync/v1/mail/exchange?scope=sessions'});
  assert.equal(b.calls,0);
});

test('no exchange if either node check fails or a grant changes mid-lookup',async t=>{
  const {a,b,state,sender,calls}=fixture(t);
  a.out.push({id:randomUUID(),text:'held until authorized'});
  state.outbound=async()=>false;assert.equal((await sender.refresh('b')).ok,false);assert.equal(calls.length,0);
  state.outbound=async()=>true;state.inbound=async()=>false;assert.equal((await sender.refresh('b')).ok,false);assert.equal(b.calls,0);
  state.inbound=async()=>{state.b={...state.b,generation:'replacement'};return true;};
  assert.equal((await sender.refresh('b')).ok,false);assert.equal(b.calls,0);assert.equal(a.out.length,1);
  state.inbound=async()=>true;state.b={...state.b,incoming:'wrong-credential'};assert.equal((await sender.refresh('b')).ok,false);assert.equal(b.calls,0);
});

test('caller accepts only its own challenge-bound authenticated reply, and refuses redirects',async t=>{
  const {a,b,state,sender,receiver}=fixture(t);
  let earlier;
  state.endpoint=async init=>{earlier=await receiver.inbound(req(init.body));return new Response(JSON.stringify(earlier));};
  assert.equal((await sender.refresh('b')).ok,true);
  state.endpoint=async()=>new Response(JSON.stringify(earlier));assert.equal((await sender.refresh('b')).ok,false);
  state.endpoint=async init=>new Response(init.body);assert.equal((await sender.refresh('b')).ok,false);
  state.endpoint=async()=>new Response(null,{status:307,headers:{location:'http://127.0.0.1/redirect'}});assert.equal((await sender.refresh('b')).ok,false);
  state.endpoint=async()=>new Response('{}'.repeat(40000));assert.equal((await sender.refresh('b')).ok,false);
  assert.equal(a.calls+b.calls,0);
});

async function engineFixture(t) {
  const tmp=await fs.realpath(os.tmpdir()), root=await fs.mkdtemp(path.join(tmp,'dsh-mail-wire-'));
  const keys=['DSH_HOME','AGENTS_HOME'], env=keys.map(k=>process.env[k]), engines=[];
  t.after(async()=>{
    engines.forEach(e=>e.dispose());keys.forEach((k,i)=>{if(env[i]===undefined)delete process.env[k];else process.env[k]=env[i];});
    assert.equal(path.dirname(root),tmp);assert.match(path.basename(root),/^dsh-mail-wire-/);await fs.rm(root,{recursive:true,force:true});
  });
  const port=async()=>{const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;};
  const [listenPort,discoveryPort]=[await port(),await port()], sToken='dshs_'+'a'.repeat(32);
  const spawn=async(deviceId,config,peerTokens,clientTokens,opts)=>{
    const home=path.join(root,deviceId),dir=path.join(home,'state','dsh-cross-sync');process.env.DSH_HOME=home;process.env.AGENTS_HOME=path.join(home,'agents');
    await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(home,'package.json'),JSON.stringify({version:'1.0.0'}));
    await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({deviceId,deviceName:deviceId,listenHost:'127.0.0.1',listenPort,discoveryPort,scopes:{sessions:false,skills:false,models:false,plugins:false},autoSyncEnabled:false,...config}));
    let record={kind:'grant',payload:{serverToken:sToken,peerTokens,clientTokens}};
    const ctx={get:key=>({credentials:{async modifyRecord(k,fn){assert.equal(k,'dsh-cross-sync/tokens');return record=await fn(record);}},agents:{get:id=>({id,session:{id,header:{id,cwd:home}}})},workspaceRegistry:{archivedSessionIds:[]}})[key]};
    const e=createSyncEngine(ctx,{packageDir:home,mailPeerCheck:()=>false,githubRequest:()=>assert.fail('No real publish or fetch'),...opts});engines.push(e);await e.start();return e;
  };
  return {spawn,local:`http://127.0.0.1:${listenPort}`,sToken};
}

test('persisted bootstrap pair exchanges offers over one pinned leg with every sync scope off; revocation cuts both directions',async t=>{
  const {spawn,local,sToken}=await engineFixture(t), repository='example/mail-fixture';
  const rToken='dshs_'+'b'.repeat(32), ci={nodeId:'nReceiver',publisherNodeId:'nPublisher',repository}, po={nodeId:'nPublisher',receiverNodeId:'nReceiver'};
  let pinned=true, inbound=ci, fetches=0;
  const pub=await spawn('pub',{serverEnabled:true,packageUpdates:{mode:'publish',transport:'github',repository},bootstrap:{allowedNodeIds:[ci.nodeId]},authorizedClients:[{id:'client',deviceId:'fol',name:'follower',bootstrap:ci}]},{},{client:rToken},{bootstrapIdentity:async()=>inbound,mailFetch:()=>assert.fail('Publisher has no outgoing leg')});
  const fol=await spawn('fol',{serverEnabled:false,peers:[{id:'peer',name:'publisher',deviceId:'pub',enabled:true,url:addr,receiverBootstrap:po}]},{peer:rToken},{},
    {bootstrapPublisherCheck:(o,g)=>pinned&&o===addr&&g.nodeId===po.nodeId&&g.receiverNodeId===po.receiverNodeId,mailFetch:(u,init)=>{assert.equal(u,url);fetches++;return fetch(local+'/sync/v1/mail/exchange',init);}});
  assert.deepEqual(await fol.mail.devices(),[{deviceId:'pub',name:'publisher'}]);assert.deepEqual(await pub.mail.devices(),[{deviceId:'fol',name:'follower'}]);
  for(const bearer of [rToken,sToken]) {
    const r=await fetch(local+'/sync/v1/mail/exchange',{method:'POST',headers:{authorization:`Bearer ${bearer}`,'content-type':'application/json'},body:'{}'});assert.equal(r.status,403);await r.text();
  }
  const sessions=await fetch(local+'/sync/v1/manifest?scope=sessions',{headers:{authorization:`Bearer ${rToken}`}});assert.equal(sessions.status,403);await sessions.text();
  const a={localSessionId:'sa',remoteSessionId:'sb',peerDeviceId:'fol'},b={localSessionId:'sb',remoteSessionId:'sa',peerDeviceId:'pub'};
  await pub.mail.offer(a);assert.deepEqual(await pub.mail.refresh('fol'),{ok:true,polled:false});
  pinned=false;assert.equal((await fol.mail.refresh('pub')).ok,false);assert.equal(fetches,0);pinned=true;
  inbound={nodeId:'nOther',publisherNodeId:'nPublisher'};assert.equal((await fol.mail.refresh('pub')).ok,false);inbound=ci;
  assert.equal((await fol.mail.refresh('pub')).ok,true);const {offerId}=await fol.mail.prepareAccept(b);await fol.mail.accept({...b,offerId});
  assert.equal((await fol.mail.refresh('pub')).ok,true);assert.equal((await fol.mail.status(b)).links[0].state,'linked');assert.equal((await pub.mail.status(a)).links[0].state,'linked');
  await pub.revokeClient('client');assert.deepEqual(await pub.mail.devices(),[]);assert.equal((await fol.mail.refresh('pub')).ok,false);
  assert.equal((await pub.mail.status(a)).links.length,0);await assert.rejects(pub.mail.send({...a,text:'not accepted'}));
  await fol.removePeer('peer');assert.deepEqual(await fol.mail.devices(),[]);assert.equal((await fol.mail.status(b)).links.length,0);
});

test('ordinary pairing requires per-client authority; reuse of a display name, device ID or URL cannot inherit a grant',async t=>{
  const {spawn,local}=await engineFixture(t),token='dshs_'+'e'.repeat(32),deviceId='peer-id';
  const e=await spawn('this-side',{serverEnabled:true},{},{},{mailFetch:()=>Promise.reject(Error('fixture offline'))});
  const fake=await e.addOrUpdatePeer({url:addr,name:deviceId,deviceId,token});assert.deepEqual(await e.mail.devices(),[]);
  await e.removePeer(fake.id);
  const claim=async(withReturn=true)=>{
    const {code}=await e.createOrRefreshPairingCode();const r=await fetch(local+'/sync/v1/pair/claim',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code,client:{deviceId,deviceName:deviceId,url:addr,...(withReturn && {returnToken:token})}})});
    assert.equal(r.status,200);return r.json();
  };
  const pair=await claim(), tuple={localSessionId:'sx',remoteSessionId:'sy',peerDeviceId:deviceId};
  assert.deepEqual(await e.mail.devices(),[{deviceId,name:deviceId}]);await e.mail.offer(tuple);
  // Re-pair with the very same public identifiers and even the same return
  // credential. The locally issued incoming identity still rotates.
  const next=await claim();assert.notEqual(next.token,pair.token);assert.deepEqual((await e.mail.status(tuple)).links,[]);
  await claim(false);assert.deepEqual(await e.mail.devices(),[],'a fresh client claiming the same URL without a return credential cannot splice onto the old outgoing peer');await claim();
  const p=await e.addOrUpdatePeer({url:addr,name:'renamed'});await e.mail.offer(tuple);
  await e.addOrUpdatePeer({id:p.id,enabled:false});await e.addOrUpdatePeer({id:p.id,enabled:true});
  assert.deepEqual((await e.mail.status(tuple)).links,[],'even two immediate toggles cannot revive the old mail grant');
  await e.mail.offer(tuple);await e.removePeer(p.id);assert.deepEqual(await e.mail.devices(),[]);assert.deepEqual((await e.mail.status(tuple)).links,[]);
  await claim();await e.mail.offer(tuple);await e.revokeClient(pair.clientId);assert.deepEqual(await e.mail.devices(),[]);assert.deepEqual((await e.mail.status(tuple)).links,[]);
});
