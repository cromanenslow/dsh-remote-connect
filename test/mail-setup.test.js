import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createMailBox} from '../lib/mail-box.js';
import {createMailSetup} from '../lib/mail-setup.js';

const code=()=>randomBytes(16).toString('hex');
const ok=()=>true, version=()=>({ok:true,status:'current',version:'1.7.0'});
const args=(role='windows',c=code())=>({role,localSessionId:`existing-${role}`,code:c});
const owner=(approve=ok)=>({check:ok,approve});

// Only the transport is in-process. Each peer has its own real SQLite mailbox,
// capabilities, locally checked platform, and distinct pre-existing Session.
async function fixture(t) {
  const tmp=await realpath(tmpdir()),root=await mkdtemp(path.join(tmp,'dsh-setup-spec-'));
  const fx={root,c:code(),nodes:new Map(),states:[],sent:[],approvals:[],wire:[],generation:'paired-A'};
  let exchange=Promise.resolve();
  const relay=async(from,to)=>{
    const a=fx.nodes.get(from),b=fx.nodes.get(to);if(!a||!b)return;
    const frames=await a.box.outbound(to,fx.generation);
    fx.wire.push(...frames.map(f=>({from,to,frame:f})));
    await a.box.ack(to,await b.box.receive(from,frames,fx.generation),fx.generation);
  };
  const refresh=(a,b)=>{
    if (!fx.nodes.has(b)) return;
    exchange=exchange.catch(()=>{}).then(async()=>{await relay(a,b);await relay(b,a);});return exchange;
  };
  for(const [name,role,other,platform] of [['A','mac','B','win32'],['B','windows','A','darwin']]) {
    const box=createMailBox({dir:path.join(root,name),self:()=>name,pairing:()=>fx.generation,deliver:async(target,payload)=>fx.states.push({name,target,payload})});
    const rows=()=>[...(name==='B'?[{deviceId:'idle-mac',platform:'darwin'},{deviceId:'unknown'},{deviceId:'linux',platform:'linux'}]:[]),{deviceId:other,platform}].map(p=>({...p,generation:fx.generation}));
    const flow=createMailSetup({box,identity:()=>({deviceId:name,platform:role==='mac'?'darwin':'win32'}),devices:rows,eligible:s=>s===`existing-${role}`,checkVersion:version,
      timeoutMs:2500,pollMs:8,refresh:id=>refresh(name,id),sendProbe:(tuple,text,expected)=>{
        fx.sent.push({name,tuple,text,expected});return box.send({...tuple,text,probeExpected:expected});}});
    const start=(c=fx.c,approve=ok)=>flow.setup(args(role,c),owner(plan=>{fx.approvals.push({name,plan});return approve(plan);}));
    fx.nodes.set(name,{name,role,start,box,flow});
  }
  fx.both=()=>Promise.all([...fx.nodes.values()].map(n=>n.start()));
  fx.pump=()=>refresh('A','B');
  t.after(async()=>{
    for(const n of fx.nodes.values())n.flow.dispose();await exchange.catch(()=>{});
    assert.equal(path.dirname(root),tmp);assert.match(path.basename(root),/^dsh-setup-spec-[\w-]+$/);
    await rm(root,{recursive:true,force:true});
  });return fx;
}

test('one paste per side, one Windows approval, one fresh question per direction; no network ACK is a pass',async t=>{
  const f=await fixture(t),results=await f.both();
  assert.deepEqual(results.map(x=>x.status),['linked-probe-queued','linked-probe-queued']);
  assert.equal(f.approvals.length,1);const [{name,plan}]=f.approvals;assert.equal(name,'B');
  assert.deepEqual([plan.localDeviceId,plan.localSessionId,plan.peerDeviceId,plan.remoteSessionId],['B','existing-windows','A','existing-mac']);
  assert.match(plan.generation,/^[a-f\d]{64}$/);assert.ok(Object.isFrozen(plan));
  assert.deepEqual(f.sent.map(x=>x.name).sort(),['A','B']);const challenges=[];
  for (const {name:n,text,expected} of f.sent) {
    const [a,b]=n==='A'?['Mac','Windows']:['Windows','Mac'];
    const c=new RegExp(`^${b} 已收到 ${a} 的问题，校验码：([a-f0-9]{16})。$`).exec(expected)?.[1];assert.ok(c);
    assert.equal(text,`会话连通自检（${a} → ${b}，校验码：${c}）。你能在本会话看到这条问题吗？如果能，请回复：${expected}`);
    challenges.push(c);
  }
  assert.notEqual(...challenges);await f.pump();await f.pump();
  assert.deepEqual(f.states.map(x=>x.payload.kind).sort(),['question','question']);
  assert.ok(!JSON.stringify(results).includes(f.c));
  for(const n of f.nodes.values()){
    const state=await n.box.status({localSessionId:`existing-${n.role}`});assert.equal(state.links[0]?.state,'linked');
    assert.equal(state.requests.find(r=>r.direction==='out').status,'waiting');
  }
  // Retrying with the same owner wording in a new turn cannot reuse a spent
  // grant or enqueue a second question.
  assert.ok((await f.both()).every(x=>!x.ok));
  assert.equal(f.approvals.length,1);assert.equal(f.sent.length,2);
  for(const n of f.nodes.values()) assert.equal((await n.box.status({localSessionId:`existing-${n.role}`})).links[0]?.state,'linked');
});

test('an old manually approved link is neither replaced nor silently reused; rejection is inert, fresh approval retests the same link',async t=>{
  const f=await fixture(t),a=f.nodes.get('A'),b=f.nodes.get('B');
  const ab={localSessionId:'existing-mac',peerDeviceId:'B',remoteSessionId:'existing-windows'};
  const ba={localSessionId:'existing-windows',peerDeviceId:'A',remoteSessionId:'existing-mac'};
  await a.box.offer(ab);await f.pump();
  const grant=await b.box.prepareAccept(ba);await b.box.accept({...ba,offerId:grant.offerId});await f.pump();await f.pump();
  const before=await Promise.all([a.box.status(ab),b.box.status(ba)]);assert.ok(before.every(s=>s.links[0]?.state==='linked'&&!s.requests.length));
  const denied=await Promise.all([a.start(f.c),b.start(f.c,()=>false)]);
  assert.equal(denied[1].status,'rejected');assert.ok(!denied[0].ok);assert.notEqual(denied[0].status,'mail_setup_timeout');
  assert.equal(f.sent.length,0);assert.equal(f.approvals.length,1);assert.equal(f.approvals[0].plan.approvalId,grant.offerId);
  assert.deepEqual(await Promise.all([a.box.status(ab),b.box.status(ba)]),before);
  assert.ok((await f.both()).every(r=>!r.ok));assert.equal(f.approvals.length,1);
  f.c=code();const results=await f.both();assert.ok(results.every(r=>r.status==='linked-probe-queued'),JSON.stringify(results));
  assert.equal(f.approvals.length,2);const plan=f.approvals.at(-1).plan;
  assert.equal(plan.reuse,true);assert.equal(plan.approvalId,grant.offerId);
  assert.notEqual(plan.offerId,grant.offerId);assert.notEqual(plan.offerId,f.approvals[0].plan.offerId);
  await f.pump();await f.pump();
  assert.equal(f.sent.length,2);
  const probes=f.wire.filter(w=>w.frame.kind==='question');assert.equal(probes.length,2);
  assert.ok(probes.every(w=>w.frame.link===grant.offerId));
  assert.equal(f.wire.filter(w=>w.frame.kind==='offer').length,1,'no new ordinary offer for old link');
  assert.equal(f.wire.filter(w=>w.frame.kind==='close').length,0,'old link never closed');
});

// Deterministic seams for hazards occurring while a native approval card is
// open. Only exact handles are removed; generic box.close is never provided.
function local(overrides={}) {
  const d='A', s='mac-chat', offerId=randomUUID(),expiresAt=Date.now()+60_000;
  const ids=new Map(),calls={meet:[],accept:[],cancel:[],offer:[],probe:[],checkVersion:0,approved:0};
  const f={ids,calls,g:'generation',platform:'win32',matches:new Set([d]),rows:[{deviceId:d,platform:'darwin'}],
    info:{ok:true,status:'current',version:'1.7.0'},expiresAt,offerId,direct:true};
  const box={
    async meet(t) {
      t.signal.throwIfAborted();calls.meet.push(t);
      if(!t.meetId){assert.ok(!ids.has(t.peerDeviceId));ids.set(t.peerDeviceId,randomUUID());}
      else assert.equal(t.meetId,ids.get(t.peerDeviceId));
      return {peerDeviceId:t.peerDeviceId,meetId:ids.get(t.peerDeviceId),...(f.matches.has(t.peerDeviceId)&&{remoteSessionId:s,offerId})};
    },
    cancelMeet:t=>{calls.cancel.push(t);},prepareAccept:()=>({ok:true,offerId:f.offerId,expiresAt:f.expiresAt,...(f.reuse && {reuse:true,approvalId:f.approvalId})}),
    accept:t=>{calls.accept.push(t);return {ok:true,state:'confirming'};},offer:t=>{calls.offer.push(t);return {ok:true,state:'offered'};},
    status:t=>({ok:true,links:[{...t,state:'linked'}]}),
  };
  const flow=createMailSetup({box,identity:()=>({deviceId:'B',platform:f.platform}),devices:()=>f.rows.map(x=>({...x,generation:f.g})),
    refresh:ok,eligible:ok,timeoutMs:1000,pollMs:2,checkVersion:()=>{calls.checkVersion++;return f.info;},
    sendProbe:(...args)=>{calls.probe.push(args);return {ok:true,status:'queued',requestId:randomUUID()};},...overrides});
  f.run=(approve=ok,opts={})=>flow.setup(args(),{check:()=>f.direct,approve:async p=>{calls.approved++;return approve(p);},...opts});
  return Object.assign(f,{flow});
}

test('validate role, version, bounded trusted candidates, and session eligibility before any registration',async()=>{
  for (const [setup,status] of [[f=>{f.platform='linux';},'mail_platform_mismatch'],[f=>{f.rows=[];},'mail_unpaired'],
    [f=>{f.rows=Array.from({length:9},(_,i)=>({deviceId:`id${i}`}));},'ambiguous-target'],
    [f=>{f.rows.push({deviceId:'A'});},'mail_unpaired'],[f=>{f.info={ok:false,status:'mail_update_required'};},'mail_update_required'],
    [f=>{f.info={ok:true,status:'unknown',version:'1.7.0'};},'mail_update_unavailable']]) {
    const f=local();setup(f);assert.equal((await f.run()).status,status);assert.equal(f.calls.meet.length,0);
  }
  const f=local({eligible:()=>false});assert.equal((await f.run()).status,'mail_session_ineligible');assert.equal(f.calls.meet.length,0);
});

test('retest approval cannot move to a different old link, even on the same Session pair',async()=>{
  const f=local();f.reuse=true;f.approvalId=randomUUID();
  assert.equal((await f.run(plan=>{assert.equal(plan.approvalId,f.approvalId);f.approvalId=randomUUID();return true;})).status,'mail_link_changed');
  assert.equal(f.calls.approved,1);assert.equal(f.calls.accept.length,0);assert.equal(f.calls.probe.length,0);
});

test('overlapping matched peers are ambiguous even if only one has known OS; no card, no arbitrary first selection',async()=>{
  const f=local();f.rows.push({deviceId:'C'});f.matches.add('C');
  assert.equal((await f.run()).status,'ambiguous-target');assert.equal(f.calls.approved,0);assert.equal(f.calls.accept.length,0);
  assert.deepEqual(f.calls.cancel.map(t=>t.peerDeviceId).sort(),['A','C']);
});

test('one native card pins the exact owner/nonce/expiry/generation; it cannot authorize a changed link or another peer',async()=>{
  for (const [mutate,status] of [[f=>{f.direct=false;return true;},'stale-turn'],[f=>{f.g='repaired';return true;},'mail_link_changed'],
    [f=>{f.offerId=randomUUID();return true;},'mail_link_changed'],[f=>{f.expiresAt++;return true;},'mail_link_changed'],
    [f=>{f.matches.add('C');return true;},'ambiguous-target'],[()=>false,'rejected'],[()=>'allowed-always','rejected']]){
    const f=local();f.rows.push({deviceId:'C'});
    assert.equal((await f.run(()=>mutate(f))).status,status);
    assert.equal(f.calls.approved,1);assert.equal(f.calls.accept.length,0);assert.equal(f.calls.probe.length,0);assert.equal(f.calls.cancel.length,2);
  }
});

test('hung card or parked peer wait is bounded; late approval after timeout, abort or disposal cannot commit',async()=>{
  for(const mode of ['timeout','abort','dispose']) {
    const f=local({timeoutMs:mode==='timeout'?50:1500}),opened=Promise.withResolvers(),decision=Promise.withResolvers(),abort=new AbortController();
    const running=f.run(plan=>{opened.resolve(plan);return decision.promise;},{signal:abort.signal});
    const plan=await opened.promise;assert.equal((await f.run()).status,'mail_setup_busy');
    if(mode==='abort')abort.abort();else if(mode==='dispose')f.flow.dispose();
    const r=await running;assert.equal(r.status,mode==='timeout'?'mail_setup_timeout':'mail_setup_cancelled');assert.ok(plan.signal.aborted);
    decision.resolve(true);await Promise.resolve();assert.equal(f.calls.accept.length,0);assert.equal(f.calls.probe.length,0);assert.equal(f.calls.cancel.length,1);
  }
  const f=local({timeoutMs:35});f.matches.clear();assert.equal((await f.run()).status,'mail_setup_timeout');assert.equal(f.calls.approved,0);
});
