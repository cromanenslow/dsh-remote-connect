import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createMailBox} from '../lib/mail-box.js';

async function fixture(t) {
  const temp=await realpath(tmpdir()); const root=await mkdtemp(path.join(temp,'dsh-mail-box-test-'));
  t.after(async()=>{assert.equal(path.dirname(root),temp);assert.match(path.basename(root),/^dsh-mail-box-test-/);await rm(root,{recursive:true,force:true});});
  const fx={time:Date.now(),key:'generation1',deliveries:[],kicks:[]};
  fx.open=(name,own=()=>name)=>createMailBox({dir:path.join(root,name),self:own,pairing:peer=>['hostA','hostB','hostC'].includes(peer)&&peer!==name?fx.key:null,
    now:()=>fx.time,kick:peer=>fx.kicks.push([name,peer]),deliver:async (id,msg,admit)=>{await fx.before?.(id,msg);assert.equal(admit(),true);fx.deliveries.push({id,...msg});}});
  fx.A=fx.open('hostA');fx.B=fx.open('hostB');
  fx.ab={localSessionId:'A',peerDeviceId:'hostB',remoteSessionId:'B'};
  fx.ba={localSessionId:'B',peerDeviceId:'hostA',remoteSessionId:'A'};
  fx.forward=async (reverse=false)=>{
    const [src,dst,s,d]=reverse?[fx.B,fx.A,'hostB','hostA']:[fx.A,fx.B,'hostA','hostB'];
    const frames=await src.outbound(d,fx.key);const ids=await dst.receive(s,frames,fx.key);await src.ack(d,ids,fx.key);return frames;
  };
  fx.connect=async()=>{
    await fx.A.offer(fx.ab);await fx.forward();
    const {offerId}=await fx.B.prepareAccept(fx.ba);await fx.B.accept({...fx.ba,offerId});
    await fx.forward(true);await fx.forward();
    for (const [box,tuple] of [[fx.A,fx.ab],[fx.B,fx.ba]])assert.equal((await box.status(tuple)).links[0].state,'linked');
  };
  return fx;
}
const denied=(action,code)=>assert.rejects(action,{code});

const code='0123456789abcdef1122334455667788';
const draft=(role,peerDeviceId,localSessionId)=>({role,peerDeviceId,localSessionId,code});
const mac=draft('mac','hostB','private_mac_chat'),win=draft('windows','hostA','private_win_chat');
async function join(box,args) {return {...args,...await box.meet(args)};}
async function matched(f,token=code) {
  const aa=await join(f.A,{...mac,code:token}),bb=await join(f.B,{...win,code:token});
  for(let i=0;i<4;i++) {await f.forward();await f.forward(true);}
  const a=await join(f.A,aa),b=await join(f.B,bb);
  assert.equal(a.remoteSessionId,win.localSessionId);assert.equal(b.remoteSessionId,mac.localSessionId);
  assert.equal(a.offerId,b.offerId);assert.notEqual(a.meetId,b.meetId);
  return {a,b};
}
async function approved(f) {
  const {a,b}=await matched(f);
  await f.A.offer(a);await f.forward();await f.B.prepareAccept(b);await f.B.accept(b);await f.forward(true);await f.forward();return {a,b};
}

test('an anonymous first leg reveals neither code nor address; copying the entire hello cannot forge proof',async t=>{
  const f=await fixture(t),a=await join(f.A,mac),[hello]=await f.forward();
  assert.equal(hello.phase,'hello');assert.doesNotMatch(JSON.stringify(hello),new RegExp(`${code}|private_mac_chat`));
  await f.A.receive('hostB',[hello]); // reflecting our real packet cannot claim or cancel another device
  const forged={...hello,phase:'proof',role:'windows',id:randomUUID(),nonce:randomUUID(),target:a.meetId};
  await f.A.receive('hostB',[forged]); // copied authenticator
  forged.auth=createHmac('sha256',Buffer.from(hello.tag,'hex')).update(JSON.stringify(['dsh/mail/meet/v1','hostB','hostA',forged.id,forged.at,forged.phase,forged.tag,forged.role,forged.nonce,forged.target,null,null])).digest('hex');
  await f.A.receive('hostB',[forged]); // valid HMAC construction but wrong key
  assert.deepEqual(await f.A.outbound('hostB'),[]);assert.equal((await f.A.meet(a)).remoteSessionId,undefined);
  const outsider=await join(f.B,{...win,code:'f'.repeat(32)});await f.forward(true);
  assert.equal((await f.B.meet(outsider)).remoteSessionId,undefined);assert.deepEqual(await f.A.outbound('hostB'),[]);
  const b=await join(f.B,win);for(let i=0;i<4;i++){await f.forward(true);await f.forward();}
  assert.equal((await f.B.meet(b)).remoteSessionId,mac.localSessionId); // first side may join much earlier
  assert.deepEqual((await f.A.status(mac)).links,[]);assert.deepEqual((await f.B.status(win)).requests,[]);assert.deepEqual(f.deliveries,[]);
});

test('polling a stable local registration does not generate another network wakeup',async t=>{
  const f=await fixture(t),a=await join(f.A,mac);for(let i=0;i<4;i++)await f.A.meet(a);
  assert.deepEqual(f.kicks,[['hostA','hostB']]);await f.A.cancelMeet(a);await f.A.cancelMeet(a);
  assert.deepEqual(f.kicks,[['hostA','hostB'],['hostA','hostB']]);
});

test('each code is pinned to one role and chat; competing claims stop both sides without a session turn',async t=>{
  const f=await fixture(t),{a,b}=await matched(f);
  await denied(()=>f.A.meet(mac),'mail_meet_unavailable'); // never reissue the nonce
  await denied(()=>f.A.meet({...mac,localSessionId:'second'}),'mail_meet_unavailable');
  await denied(()=>f.A.meet(a),'mail_meet_unavailable');await f.forward();
  await denied(()=>f.B.meet(b),'mail_meet_unavailable');assert.deepEqual(f.deliveries,[]);
  const aa=await join(f.A,{...mac,code:'1'.repeat(32)}),bb=await join(f.B,{...win,role:'mac',code:aa.code});
  await f.forward();await f.forward(true);
  await denied(()=>f.A.meet(aa),'mail_meet_unavailable');await denied(()=>f.B.meet(bb),'mail_meet_unavailable');
});

test('parallel candidates use independent challenges; two real participants are ambiguous, cancelling an idle leg preserves the winner',async t=>{
  const f=await fixture(t);const c=f.open('hostC');
  const a=await join(f.A,mac),other=await join(f.A,{...mac,peerDeviceId:'hostC'});assert.notEqual(other.meetId,a.meetId);
  const bb=await join(f.B,win);await f.forward(true);
  await f.A.cancelMeet(other);for(let i=0;i<4;i++){await f.forward();await f.forward(true);}
  assert.equal((await f.A.meet(a)).remoteSessionId,bb.localSessionId);
  const again={...mac,code:'a'.repeat(32)};
  const x=await join(f.A,again),y=await join(f.A,{...again,peerDeviceId:'hostC'});
  await join(f.B,{...win,code:again.code});await join(c,{...win,code:again.code,localSessionId:'third'});
  await f.forward(true);await f.A.receive('hostC',await c.outbound('hostA'));
  await denied(()=>f.A.meet(x),'mail_meet_unavailable');await denied(()=>f.A.meet(y),'mail_meet_unavailable');assert.deepEqual(f.deliveries,[]);
});

test('host replacement, clock expiry and pairing rotation reject old proofs, polls and bound offers',async t=>{
  const f=await fixture(t),{a,b}=await matched(f);await f.A.offer(a);const [offer]=await f.A.outbound('hostB');
  f.A=f.open('hostA');await denied(()=>f.A.meet(a),'mail_meet_unavailable');await denied(()=>f.A.meet(mac),'mail_meet_unavailable');
  assert.equal((await f.A.outbound('hostB')).some(x=>x.kind==='offer'),false);await denied(()=>f.A.offer(a),'mail_meet_unavailable');
  f.time+=600001;await f.B.receive('hostA',[offer]);await denied(()=>f.B.meet(b),'mail_meet_unavailable');assert.deepEqual((await f.B.status(win)).links,[]);
  const next={...mac,code:'b'.repeat(32)};const x=await join(f.A,next),old=f.key;
  f.key='rotated';await denied(()=>f.A.meet({...x,expectedGeneration:old}),'mail_unpaired');
  await denied(()=>f.A.meet(x),'mail_meet_unavailable');await denied(()=>f.A.meet(next),'mail_meet_unavailable');
  assert.deepEqual(await f.A.outbound('hostB'),[]);
});

test('expected-link guard cannot accept or remove a different invitation, or run a cancelled write',async t=>{
  const f=await fixture(t),{a,b}=await matched(f);
  await f.A.offer({...mac,remoteSessionId:win.localSessionId});await f.forward();
  await denied(()=>f.A.offer(a),'mail_link_pending');await denied(()=>f.B.prepareAccept(b),'mail_link_pending');
  await denied(()=>f.B.accept(b),'mail_link_pending');await f.B.cancelMeet(b);assert.equal((await f.B.status(win)).links[0].state,'invited');
  await denied(()=>f.A.offer({...a,signal:AbortSignal.abort()}),'mail_unavailable');
  await denied(()=>f.A.meet({...a,signal:AbortSignal.abort()}),'mail_unavailable');
});

test('even a previously authentic and unexpired proof/address cannot answer a fresh local challenge',async t=>{
  const old=await fixture(t);await join(old.A,mac);await join(old.B,win);
  const captured=[];
  for(let i=0;i<3;i++){await old.forward();captured.push(...await old.forward(true));}
  assert.deepEqual(new Set(captured.map(x=>x.phase)),new Set(['hello','proof','address']));
  const fresh=await fixture(t),a=await join(fresh.A,mac);
  for(const frame of captured)await fresh.A.receive('hostB',[frame]);
  const result=await fresh.A.meet(a);assert.equal(result.remoteSessionId,undefined);assert.equal(result.offerId,undefined);
  const outbound=await fresh.A.outbound('hostB');assert.equal(outbound.some(x=>x.session!==undefined),false);
  assert.deepEqual(fresh.deliveries,[]);assert.deepEqual((await fresh.A.status(mac)).links,[]);
});

test('a closed fresh channel cannot be re-offered by replay or by reusing the same matched handle',async t=>{
  const f=await fixture(t),{a,b}=await matched(f);await f.A.offer(a);const [offer]=await f.forward();await f.A.close(a);await f.forward();
  await f.B.receive('hostA',[{...offer,id:randomUUID()}]);assert.deepEqual((await f.B.status(win)).links,[]);
  await denied(()=>f.A.offer(a),'mail_link_changed');await denied(()=>f.B.prepareAccept(b),'mail_link_changed');
});

test('retesting an established link needs a fresh exact approval, signed for both nonces and the old channel',async t=>{
  const f=await fixture(t);f.ab={...mac,remoteSessionId:win.localSessionId};f.ba={...win,remoteSessionId:mac.localSessionId};await f.connect();
  const {a,b}=await matched(f);await denied(()=>f.B.prepareAccept(b),'mail_no_invitation');
  const {approvalId}=await f.A.offer(a);assert.notEqual(approvalId,a.offerId);await f.forward();
  assert.equal((await f.B.prepareAccept(b)).approvalId,approvalId);await denied(()=>f.B.accept({...b,approvalId:randomUUID()}),'mail_no_invitation');
  await denied(()=>f.A.send({...a,text:'no'}),'mail_not_linked');await denied(()=>f.B.send({...b,text:'no'}),'mail_not_linked');
  await f.B.accept({...b,approvalId});await denied(()=>f.B.send({...b,text:'too soon'}),'mail_not_linked');
  const [approved]=await f.forward(true);assert.equal(approved.phase,'approved');await f.forward();
  for(const [box,r] of [[f.A,a],[f.B,b]])assert.equal((await box.status(r)).links[0].state,'linked');
  await f.A.send({...a,text:'check',probeExpected:'ok'});await f.B.send({...b,text:'check',probeExpected:'ok'});
  const {a:x,b:y}=await matched(f,'1'.repeat(32));assert.equal((await f.A.offer(x)).approvalId,approvalId);await f.forward();await f.B.prepareAccept(y);
  await f.A.receive('hostB',[approved]);await denied(()=>f.A.send({...x,text:'not this run'}),'mail_not_linked');
  await f.B.cancelMeet(y);await f.forward(true);await f.A.cancelMeet(x);
  assert.equal((await f.A.status(mac)).links[0].state,'linked');assert.equal((await f.B.status(win)).links[0].state,'linked');
});

test('replacing a previewed established channel cannot authorize or tear down its replacement',async t=>{
  const f=await fixture(t);f.ab={...mac,remoteSessionId:win.localSessionId};f.ba={...win,remoteSessionId:mac.localSessionId};await f.connect();
  const {a,b}=await matched(f);await f.A.offer(a);await f.forward();const {approvalId}=await f.B.prepareAccept(b);
  await f.A.close(f.ab);await f.forward();await f.connect();
  await denied(()=>f.B.accept({...b,approvalId}),'mail_link_changed');await denied(()=>f.A.send({...a,text:'wrong channel'}),'mail_link_changed');
  await f.B.cancelMeet(b);await f.A.cancelMeet(a);assert.equal((await f.A.status(mac)).links[0].state,'linked');assert.equal((await f.B.status(win)).links[0].state,'linked');
});

test('meet identities are mandatory and MACs bind the exact device pair, not just its valid shared code',async t=>{
  const f=await fixture(t);await denied(()=>f.open('absent',()=>null).meet(mac),'mail_unavailable');
  const a=await join(f.A,mac),c=await join(f.A,{...mac,peerDeviceId:'hostC'});const b=await join(f.B,win);const hello=await f.B.outbound('hostA');
  await f.A.receive('hostC',hello);assert.deepEqual((await f.A.outbound('hostC')).map(x=>x.phase),['hello']);
  await f.forward(true);for(let i=0;i<4;i++){await f.forward();await f.forward(true);}
  assert.equal((await f.A.meet(a)).remoteSessionId,b.localSessionId);assert.equal((await f.A.meet(c)).remoteSessionId,undefined);
});

for(const [outcome,returns,mark,text] of [
  ['exact','  verified token  ','passed','双向自检｜本方向通过：verified token'],
  ['mismatch','untrusted wrong reply','failed','双向自检｜本方向失败：对端回信与本次校验值不符。'],
  ['unavailable',null,'failed','双向自检｜本方向失败：对端未能处理本次自检。'],
])test(`probe verdict: ${outcome}; local comparison is scoped to one guarded request and no wire frame can set a verdict`,async t=>{
  const f=await fixture(t),{a,b}=await approved(f),probeExpected='verified token';
  await denied(()=>f.A.send({...mac,remoteSessionId:win.localSessionId,text:'not guarded',probeExpected}),'mail_probe_invalid');
  const {requestId}=await f.A.send({...a,text:'fixed question',probeExpected});
  await denied(()=>f.A.send({...a,text:'again',probeExpected}),'mail_meet_unavailable');
  assert.equal((await f.B.meet(b)).offerId,b.offerId); // consuming one side does not withdraw the other
  if(!returns)f.before=()=>{throw new Error('unavailable');};
  const [q]=await f.forward();assert.equal(q.probeExpected,undefined);assert.equal(f.deliveries[0]?.probeResult,undefined);
  f.before=undefined;if(returns) await f.B.reply({localSessionId:b.localSessionId,requestId:f.deliveries[0].requestId,text:returns});
  const [answer]=await f.B.outbound('hostA');const before=f.deliveries.length;
  await f.A.receive('hostB',[{...answer,id:randomUUID(),request:randomUUID()},{...answer,id:randomUUID(),probeResult:'passed'}]);assert.equal(f.deliveries.length,before);
  f.before=()=>{throw Object.assign(new Error(),{code:'mail_session_busy'});};assert.deepEqual(await f.A.receive('hostB',[answer]),[]);
  f.before=undefined;await f.forward(true);assert.equal(f.deliveries.at(-1).requestId,requestId);assert.equal(f.deliveries.at(-1).probeResult,mark);assert.equal(f.deliveries.at(-1).text,text);
  await f.A.receive('hostB',[{...answer,id:randomUUID()}]);assert.equal(f.deliveries.length,before+1);
});

test('both existing sessions can initiate; binding survives restart and routes each explicit reply only once',async t=>{
  const f=await fixture(t);await f.connect(); f.B=f.open('hostB');
  for (const reverse of [false,true]) {
    const [source,destination,out,back]=reverse?[f.B,f.A,f.ba,f.ab]:[f.A,f.B,f.ab,f.ba];
    const q=await source.send({...out,text:'hello'});const frames=await f.forward(reverse);
    assert.equal(f.deliveries.at(-1).id,back.localSessionId);
    const handle=f.deliveries.at(-1).requestId;assert.notEqual(handle,q.requestId);
    await denied(()=>destination.reply({localSessionId:'wrong',requestId:handle,text:'bad'}),'mail_request_unavailable');
    await denied(()=>destination.reply({localSessionId:back.localSessionId,requestId:q.requestId,text:'bad'}),'mail_request_unavailable');
    const n=f.deliveries.length;await destination.receive(back.peerDeviceId,frames);assert.equal(f.deliveries.length,n);
    await destination.reply({localSessionId:back.localSessionId,requestId:handle,text:'reply'});
    await denied(()=>destination.reply({localSessionId:back.localSessionId,requestId:handle,text:'again'}),'mail_request_unavailable');
    await f.forward(!reverse);assert.equal(f.deliveries.at(-1).requestId,q.requestId);assert.equal(f.deliveries.at(-1).id,out.localSessionId);
    await denied(()=>source.reply({localSessionId:out.localSessionId,requestId:q.requestId,text:'loop'}),'mail_request_unavailable');
  }
});

test('mere pairing, remote nonce, forged recipient, replay and substituted or expired previews cannot open a session',async t=>{
  const f=await fixture(t);await denied(()=>f.A.send({...f.ab,text:'no'}),'mail_not_linked');
  await f.A.offer(f.ab);const [offer]=await f.forward();
  assert.deepEqual((await f.B.status({localSessionId:'B2'})).links,[]);
  await denied(()=>f.B.accept({...f.ba,offerId:randomUUID()}),'mail_no_invitation');
  await f.B.receive('hostA',[{...offer,id:randomUUID(),kind:'accept'}]);
  await f.B.receive('hostA',[{...offer,id:randomUUID(),kind:'question',request:randomUUID(),text:'injected'}]);
  assert.equal((await f.B.status(f.ba)).links[0].state,'invited');assert.equal(f.deliveries.length,0);
  const {offerId}=await f.B.prepareAccept(f.ba);f.time+=600001;
  await denied(()=>f.B.accept({...f.ba,offerId}),'mail_no_invitation');
  await f.B.receive('hostA',[offer]);assert.deepEqual((await f.B.status(f.ba)).links,[]);
  await f.connect(); const q=await f.A.send({...f.ab,text:'one'});const [frame]=await f.A.outbound('hostB');
  await f.B.receive('hostA',[{...frame,to:'unauthorized',id:randomUUID()}]);assert.equal(f.deliveries.length,0);
  await f.A.close(f.ab);await f.forward();await f.B.receive('hostA',[frame]);assert.equal(f.deliveries.length,0);
  await denied(()=>f.B.send({...f.ba,text:q.requestId}),'mail_not_linked');
});

test('busy before inbox effects retries; unknown outcomes are not reinjected; pair rotation cannot revive old routes',async t=>{
  const f=await fixture(t);await f.connect();await f.A.send({...f.ab,text:'queued while busy'});
  let attempts=0;f.before=async()=>{if(!attempts++)throw Object.assign(new Error('busy'),{code:'mail_session_busy'});};
  const [frame]=await f.A.outbound('hostB');const results=await Promise.all([f.B.receive('hostA',[frame]),f.B.receive('hostA',[frame])]);
  assert.deepEqual(results,[[],[frame.id]]);await f.A.ack('hostB',results[1]);assert.equal(f.deliveries.length,1);
  f.before=async()=>{throw new Error('outcome unknown');};await f.A.send({...f.ab,text:'uncertain'});
  const [again]=await f.forward();await f.B.receive('hostA',[again]);assert.equal(f.deliveries.length,1);
  await f.forward(true);assert.equal((await f.A.status(f.ab)).requests.at(-1).status,'unavailable');
  const old=f.key;f.key='rotated';await denied(()=>f.B.receive('hostA',[frame],old),'mail_unpaired');
  assert.equal((await f.A.status(f.ab)).links.length,0);assert.equal((await f.B.status(f.ba)).links.length,0);
  await denied(()=>f.A.send({...f.ab,text:'forbidden'}),'mail_not_linked');
});

test('closing after receipt but before native dispatch invalidates its admission; neither direction exposes transcript',async t=>{
  const f=await fixture(t);await f.connect();
  await f.A.send({...f.ab,text:'not to be delivered'}); f.before=()=>f.B.close(f.ba);
  await f.forward();assert.equal(f.deliveries.length,0);
  assert.doesNotMatch(JSON.stringify(await f.A.status(f.ab)),/not to be delivered/);
  assert.doesNotMatch(JSON.stringify(await f.B.status(f.ba)),/not to be delivered/);
});

test('valid source still cannot flood a linked session or attach extra data',async t=>{
  const f=await fixture(t);await f.connect();
  await f.A.send({...f.ab,text:'limited'});const [base]=await f.forward();
  for(const p of [{text:'中'.repeat(1366)},{path:'/tmp/local'},{kind:'command'}])await f.B.receive('hostA',[{...base,...p,id:randomUUID(),request:randomUUID()}]);
  assert.equal(f.deliveries.length,1);
  for(let i=0;i<15;i++)await f.B.receive('hostA',[{...base,id:randomUUID(),request:randomUUID()}]);
  assert.equal(f.deliveries.length,12);assert.equal((await f.B.outbound('hostA'))[0].kind,'unavailable');
  f.time+=61000;await f.B.receive('hostA',[{...base,id:randomUUID(),request:randomUUID()}]);assert.equal(f.deliveries.length,13);
});
