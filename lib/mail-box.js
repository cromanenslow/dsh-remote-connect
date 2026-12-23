// Local authority ledger. Peer-supplied session identifiers are addresses, never authorization.
// Only the in-process owner tool can create a local offer or approve a remote one.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

const OFFER = 10 * 60_000, TRANSIT = 30 * 60_000, CLOCK = 90_000, REQUEST = 24 * 3600_000;
const CAP = { links:128, requests:512, out:256, seen:4096, meets:256 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validUuid = s => typeof s === 'string' && s.length === 36 && UUID.test(s);
const validId = s => typeof s === 'string' && s.length > 0 && s.length <= 128 && !/[^a-zA-Z0-9_-]/.test(s);
const validText = s => typeof s === 'string' && s.trim().length && Buffer.byteLength(s) <= 4096 && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s);
const fail = code => Object.assign(new Error(code),{code});
const insist = (v, code='mail_invalid') => { if (!v) throw fail(code); };
const ttl = kind => ['offer','accept','ready'].includes(kind) ? OFFER : TRANSIT;
const fresh = () => ({ version:1, links:[], requests:[], out:[], seen:[], meets:[] });
const tuple = a => { insist(a && [a.localSessionId,a.peerDeviceId,a.remoteSessionId].every(validId)); return {localSessionId:a.localSessionId,peerDeviceId:a.peerDeviceId,remoteSessionId:a.remoteSessionId}; };
const matches = (a,b) => a.localSessionId===b.localSessionId && a.peerDeviceId===b.peerDeviceId && a.remoteSessionId===b.remoteSessionId;
const linkOf = (db,a) => db.links.find(x=>matches(x,a));
const privatePath = (file,dir=false) => { const s=lstatSync(file); insist(dir?s.isDirectory():s.isFile()&&s.nlink===1,'mail_storage'); };

// A single bounded transaction snapshot keeps the outbox, reply routes and replay reservations
// in lockstep. SQLite also serializes a replacement Host instance and recovers on process exit.
// Load the optional Node builtin only on use; an unsupported runtime cannot break ordinary sync.
function storage(base, DatabaseSync, transaction) {
  const folder=path.join(base,'agent-mail'), file=path.join(folder,'mail.sqlite');
  let db;
  try {
    mkdirSync(folder,{mode:0o700,recursive:true}); privatePath(folder,true);
    const fd=openSync(file,constants.O_RDWR|constants.O_CREAT|(constants.O_NOFOLLOW??0),0o600); closeSync(fd); privatePath(file);
    db=new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=400; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), doc TEXT NOT NULL); BEGIN IMMEDIATE');
    const row=db.prepare('SELECT doc FROM ledger WHERE id=1').get();
    if (row && row.doc.length>6*1024*1024) throw fail('mail_storage');
    const s=row?JSON.parse(row.doc):fresh();
    s.meets??=[]; // additive migration from the address-only mailbox
    insist(s?.version===1 && Object.entries(CAP).every(([k,n])=>Array.isArray(s[k])&&s[k].length<=n),'mail_storage');
    const result=transaction(s);
    const doc=JSON.stringify(s);
    if (doc!==row?.doc && (row || Object.keys(CAP).some(k=>s[k].length))) {
      insist(Buffer.byteLength(doc)<=6*1024*1024,'mail_capacity');
      db.prepare('INSERT OR REPLACE INTO ledger(id,doc) VALUES(1,?)').run(doc);
    }
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (typeof err?.code==='string' && err.code.startsWith('mail_')) throw err;
    throw fail('mail_storage');
  } finally { db?.close(); }
}

const isQuestion = kind => kind==='question'||kind==='reply';
const hex = (v,n) => typeof v==='string' && v.length===n && !/[^0-9a-f]/.test(v);
const roleOK = r => r==='windows'||r==='mac';
const tagFor = code => createHash('sha256').update('dsh/mail/meet/tag/v1:'+code).digest('hex');
const keyFor = code => createHash('sha256').update('dsh/mail/meet/key/v1:'+code).digest();
const mac = (key,...values) => createHmac('sha256',key).update(JSON.stringify(values)).digest('hex');
const reusePhase = phase => ['reuse','approved','verified'].includes(phase);
const signature = (key,f,from,to) => mac(key,'dsh/mail/meet/v1',from,to,f.id,f.at,f.phase,f.tag,f.role,f.nonce,f.target??null,f.session??null,f.channel??null);
function meetFrame(f,t) {
  if (f.kind!=='meet'||!hex(f.tag,64)||!validUuid(f.nonce)||!roleOK(f.role)||!hex(f.auth,64)
      ||!Number.isSafeInteger(f.at)||f.at>t+CLOCK||f.at+OFFER<=t) return false;
  const keys=['id','kind','tag','at','role','nonce','phase','auth'];
  if (f.phase==='proof'||f.phase==='address'||reusePhase(f.phase)) { if (!validUuid(f.target)) return false; keys.push('target'); }
  if (f.phase==='address') { if (!validId(f.session)) return false; keys.push('session'); }
  if (reusePhase(f.phase)) { if (!validUuid(f.channel)) return false; keys.push('channel'); }
  else if (!['hello','proof','address','stop'].includes(f.phase)) return false;
  return keys.length===Object.keys(f).length && keys.every(k=>Object.hasOwn(f,k));
}
function offerFor(key,m) {
  const [w,a]=m.role==='windows'?[m.nonce,m.other]:[m.other,m.nonce];
  const h=mac(key,'dsh/mail/meet/offer/v1',w,a);
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
}
function frameValid(f,t) {
  if (!f||typeof f!=='object'||Array.isArray(f)||!validUuid(f.id)||!validUuid(f.link)||![f.from,f.to].every(validId)
      || !Number.isSafeInteger(f.at)||f.at>t+CLOCK||f.at+ttl(f.kind)<=t) return false;
  if (!['offer','accept','ready','close','question','reply','unavailable'].includes(f.kind)) return false;
  const keys=['at','from','id','kind','link','to'];
  if (isQuestion(f.kind)||f.kind==='unavailable') { if (!validUuid(f.request)) return false; keys.push('request'); }
  if (isQuestion(f.kind)) { if (!validText(f.text)) return false; keys.push('text'); }
  return keys.length===Object.keys(f).length && keys.every(k=>Object.hasOwn(f,k));
}

export function createMailBox({dir,pairing,deliver,kick,signal,self:selfId,now=Date.now}) {
  let driver,sqlite;
  // Only the hash tombstone and the temporary protocol state go to disk. A reload loses
  // the secret, so neither polls nor previously queued address frames can revive consent.
  const boot=randomUUID(), keys=new Map();
  const own=()=>{const id=typeof selfId==='function'?selfId():null;return validId(id)?id:null;};
  const receiving=new Map();
  const generation = device => {
    const g=pairing(device);
    return typeof g==='string' && g.length>=1 && g.length<=256 ? g : null;
  };
  const wake = peer => { try { Promise.resolve(kick?.(peer)).catch(()=>{}); } catch {} };
  async function edit(use) {
    if (signal?.aborted) throw fail('mail_unavailable');
    driver??=import('node:sqlite').catch(()=>{throw fail('mail_storage');});
    const {DatabaseSync}=await driver;sqlite=DatabaseSync;
    if (signal?.aborted) throw fail('mail_unavailable');
    return storage(dir,DatabaseSync,s=>{
      const time=now();
      for (const [tag,entry] of keys) if (entry.until<=time) keys.delete(tag);
      const current=new Map();
      for (const k of Object.keys(CAP)) s[k]=s[k].filter(x=>{
        if (x.until && x.until<=time) return false;
        if (k==='meets') return true; // even pair rotation cannot re-arm the same code
        if (k==='out' && x.frame.kind==='meet' && (x.boot!==boot||x.selfId!==own())) return false;
        if (!current.has(x.peerDeviceId)) current.set(x.peerDeviceId,generation(x.peerDeviceId));
        return current.get(x.peerDeviceId)===x.gen;
      });
      for(const m of s.meets) if (!m.stopped&&!m.spent&&m.expiresAt>time) {
        if (!current.has(m.peerDeviceId)) current.set(m.peerDeviceId,generation(m.peerDeviceId));
        // A later grant that happens to look identical cannot revive a witnessed revocation.
        if (m.boot!==boot||m.selfId!==own()||current.get(m.peerDeviceId)!==m.gen)stopMeet(s,m,time);
      }
      for (const l of [...s.links]) if (l.setup) {
        const m=s.meets.find(x=>x.nonce===l.setup);
        if (!m||m.boot!==boot||m.stopped||m.expiresAt<=time) {
          remove(s,l); if(s.out.length<CAP.out)queue(s,l,'close',time);
        }
      }
      return use(s,time);
    });
  }
  const requirePair = peer => { const gen=generation(peer); insist(gen,'mail_unpaired'); return gen; };
  function queue(s,l,kind,t,props={}) {
    insist(s.out.length<CAP.out,'mail_capacity');
    const frame={id:randomUUID(),link:l.link,kind,from:l.localSessionId,to:l.remoteSessionId,at:t,...props};
    s.out.push({peerDeviceId:l.peerDeviceId,gen:l.gen,until:t+ttl(kind),frame});
    return frame.id;
  }
  function remove(s,l) {
    s.links=s.links.filter(x=>x!==l);
    s.requests=s.requests.filter(x=>x.peerDeviceId!==l.peerDeviceId||x.link!==l.link);
    s.out=s.out.filter(x=>x.peerDeviceId!==l.peerDeviceId||x.frame.link!==l.link);
  }
  const linked = (s,a) => {const l=linkOf(s,a); insist(l?.state==='linked','mail_not_linked'); return l;};
  const pending = (s,a,id,t) => {const l=linkOf(s,a); insist(l?.state==='invited'&&l.until>t&&(!id||l.link===id),'mail_no_invitation'); return l;};
  function putMeet(s,m,phase,t) {
    const key=keys.get(m.tag)?.key;
    insist(key&&s.out.length<CAP.out,'mail_capacity');
    const frame={id:randomUUID(),kind:'meet',phase,tag:m.tag,at:t,role:m.role,nonce:m.nonce};
    if (phase==='proof'||phase==='address'||reusePhase(phase)) frame.target=m.other;
    if (phase==='address') frame.session=m.localSessionId;
    if (reusePhase(phase)) frame.channel=m.reuse;
    insist(m.selfId&&m.selfId===own(),'mail_unavailable');frame.auth=signature(key,frame,m.selfId,m.peerDeviceId);
    s.out.push({peerDeviceId:m.peerDeviceId,gen:m.gen,boot,selfId:m.selfId,until:m.expiresAt,frame});
  }
  function stopMeet(s,m,t) {
    if(m.stopped||m.spent) return false;
    m.stopped=true;
    s.out=s.out.filter(x=>x.frame.kind!=='meet'||x.frame.nonce!==m.nonce);
    const l=linkOf(s,m);
    if (l&&l.gen===m.gen&&l.link===m.offerId&&l.setup===m.nonce) { remove(s,l); if(s.out.length<CAP.out)queue(s,l,'close',t); }
    if(m.boot===boot&&m.selfId&&m.selfId===own()&&m.gen===generation(m.peerDeviceId)&&keys.has(m.tag)&&m.expiresAt>t&&s.out.length<CAP.out)putMeet(s,m,'stop',t);
    return true;
  }
  function onMeet(s,f,peer,gen,t) {
    if (!meetFrame(f,t)) return;
    const m=s.meets.find(x=>x.tag===f.tag&&x.peerDeviceId===peer&&x.gen===gen&&x.boot===boot);
    if (!m||m.expiresAt<=t||m.stopped) return;
    const key=keys.get(m.tag)?.key;
    if (!key||!m.selfId||m.selfId!==own()||f.auth!==signature(key,f,peer,m.selfId)||f.nonce===m.nonce) return; // includes relay between paired devices
    if (f.target!==undefined&&f.target!==m.nonce) return;
    const series=s.meets.filter(x=>x.tag===m.tag);
    // A correctly signed claim by another candidate (even before address disclosure)
    // means the code no longer designates a unique device. Don't pick the fastest one.
    if (f.phase==='stop'||f.role===m.role||(m.other&&f.nonce!==m.other)||series.some(x=>x!==m&&!x.stopped&&x.other)) {
      for (const x of series)stopMeet(s,x,t);return;
    }
    m.other=f.nonce; m.offerId=offerFor(key,m);
    if (!m.proved) {putMeet(s,m,'proof',t);m.proved=true;}
    if (f.phase!=='hello'&&!m.revealed) {putMeet(s,m,'address',t);m.revealed=true;}
    if (f.phase==='address') {
      if (m.remoteSessionId&&m.remoteSessionId!==f.session) {stopMeet(s,m,t);return;}
      m.remoteSessionId=f.session;
    }
    if (f.phase==='reuse'&&m.role==='windows') {
      if (m.reuseRequest&&m.reuseRequest!==f.channel) {stopMeet(s,m,t);return;}
      m.reuseRequest=f.channel;
    } else if (f.phase==='approved'||f.phase==='verified') {
      const l=linkOf(s,m);
      if (!l||l.state!=='linked'||l.gen!==gen||l.link!==f.channel||m.reuse!==f.channel)return;
      if (f.phase==='approved'&&m.role==='mac'&&m.stage==='offered') {
        putMeet(s,m,'verified',t);m.stage='linked';
      } else if (f.phase==='verified'&&m.role==='windows'&&m.stage==='confirming')m.stage='linked';
    }
  }
  function guard(s,a,args,t,step) {
    insist(!args.signal?.aborted,'mail_unavailable');
    if (!Object.hasOwn(args,'meetId')) return;
    insist(validUuid(args.meetId)&&validUuid(args.offerId),'mail_meet_invalid');
    const gen=requirePair(a.peerDeviceId);
    if(args.expectedGeneration!==undefined)insist(gen===args.expectedGeneration,'mail_unpaired');
    const m=s.meets.find(x=>x.nonce===args.meetId&&x.boot===boot&&matches(x,a)&&x.gen===gen&&x.offerId===args.offerId);
    insist(m&&!m.stopped&&m.expiresAt>t&&!m.spent,'mail_meet_unavailable');
    const l=linkOf(s,a);
    if (m.freshOpened) insist(l&&l.gen===gen&&l.link===m.offerId,'mail_link_changed');
    else if (m.reuse) insist(l&&l.state==='linked'&&l.gen===gen&&l.link===m.reuse&&!l.setup,'mail_link_changed');
    else if (step==='prepare'&&m.reuseRequest) {
      insist(m.role==='windows'&&l&&l.state==='linked'&&l.gen===gen&&l.link===m.reuseRequest&&!l.setup,'mail_link_changed');
      m.reuse=l.link;m.stage='invited';
    } else if (l&&l.link!==m.offerId) {
      if (l.state!=='linked'||l.setup)throw fail('mail_link_pending');
      if(step==='prepare')throw fail('mail_no_invitation');
      insist(step==='offer'&&m.role==='mac'&&l.gen===gen,'mail_already_linked');
      m.reuse=l.link;m.stage='offered';putMeet(s,m,'reuse',t);
    }
    return m;
  }
  const track = (s,l,fields,t) => {
    insist(s.requests.length<CAP.requests,'mail_capacity');
    s.requests.push({...tuple(l),link:l.link,gen:l.gen,until:t+REQUEST,...fields});
  };
  const self = {
    async meet({localSessionId,peerDeviceId,role,code,meetId,expectedGeneration,signal:caller}) {
      insist(validId(localSessionId)&&validId(peerDeviceId)&&roleOK(role)&&hex(code,32)&&(meetId===undefined||validUuid(meetId)),'mail_meet_invalid');
      const tag=tagFor(code),notify=new Set();
      const r=await edit((s,t)=>{
        const device=own();insist(device&&device!==peerDeviceId&&!caller?.aborted,'mail_unavailable');const gen=requirePair(peerDeviceId);
        if(expectedGeneration!==undefined)insist(gen===expectedGeneration,'mail_unpaired');
        const series=s.meets.filter(x=>x.tag===tag);
        let m=series.find(x=>x.peerDeviceId===peerDeviceId);
        if (meetId===undefined&&series.some(x=>x.localSessionId!==localSessionId||x.role!==role)) {
          for(const x of series)if(stopMeet(s,x,t))notify.add(x.peerDeviceId);return null;
        }
        if (meetId===undefined&&!m) {
          if(series.some(x=>x.boot!==boot||x.stopped||x.spent||x.expiresAt<=t||x.gen!==generation(x.peerDeviceId)))return null;
          insist(s.meets.length<CAP.meets&&s.out.length<CAP.out&&(keys.has(tag)||keys.size<CAP.meets),'mail_capacity');
          m={tag,boot,selfId:device,nonce:randomUUID(),role,localSessionId,peerDeviceId,gen,expiresAt:series[0]?.expiresAt??t+OFFER,until:t+REQUEST};
          keys.set(tag,{key:keyFor(code),until:m.expiresAt});s.meets.push(m);putMeet(s,m,'hello',t);notify.add(peerDeviceId);
        } else if (meetId===undefined) {
          return null; // commit the ambiguity barrier before reporting failure
        } else if (!m||m.nonce!==meetId||m.role!==role||m.localSessionId!==localSessionId||m.peerDeviceId!==peerDeviceId||m.boot!==boot||m.gen!==gen||m.stopped||m.spent||m.expiresAt<=t) return null;
        return {peerDeviceId,meetId:m.nonce,...(m.remoteSessionId&&{remoteSessionId:m.remoteSessionId,offerId:m.offerId})};
      });for(const p of notify)wake(p);insist(r,'mail_meet_unavailable');return r;
    },
    async cancelMeet({localSessionId,peerDeviceId,meetId}) {
      insist(validId(localSessionId)&&validId(peerDeviceId)&&validUuid(meetId),'mail_meet_invalid');
      const changed=await edit((s,t)=>{const m=s.meets.find(x=>x.nonce===meetId&&x.boot===boot&&x.peerDeviceId===peerDeviceId&&x.localSessionId===localSessionId&&x.gen===generation(peerDeviceId));return m&&stopMeet(s,m,t);});
      if(changed)wake(peerDeviceId);return {ok:true};
    },
    async status(args={}) {
      const {localSessionId,peerDeviceId}=args;
      insist(validId(localSessionId)&&(!peerDeviceId||validId(peerDeviceId)));
      return edit((s,t)=>{
        const m=guard(s,args,args,t);
        const selection=x=>x.localSessionId===localSessionId&&(!peerDeviceId||x.peerDeviceId===peerDeviceId)&&(!m||(x.remoteSessionId===m.remoteSessionId&&x.link===(m.reuse??m.offerId)));
        return {ok:true,localSessionId,links:s.links.filter(selection).map(({peerDeviceId,remoteSessionId,state,until})=>({peerDeviceId,remoteSessionId,state:m?.reuse?m.stage:state,...(until&&{expiresAt:until})})),
          requests:m?[]:s.requests.filter(selection).slice(-32).map(r=>({peerDeviceId:r.peerDeviceId,remoteSessionId:r.remoteSessionId,requestId:r.handle,direction:r.direction,status:r.stage==='queued'&&r.transitUntil<=t?'expired':r.stage}))};
      });
    },
    async offer(args) {
      const a=tuple(args);
      const r=await edit((s,t)=>{
        const gen=requirePair(a.peerDeviceId),prior=linkOf(s,a);
        const m=guard(s,a,args,t,'offer');if(m)insist(m.role==='mac','mail_meet_invalid');
        if(m?.reuse)return {ok:true,state:'offered',expiresAt:m.expiresAt,reuse:true,approvalId:m.reuse};
        if (prior?.state==='offered') return {ok:true,state:'offered',expiresAt:prior.until};
        insist(!prior,'mail_link_pending');
        insist(s.links.length<CAP.links,'mail_capacity');
        const l={...a,gen,state:'offered',link:m?.offerId??randomUUID(),until:t+OFFER,...(m&&{setup:m.nonce})};
        if(m)m.freshOpened=true;
        s.links.push(l); queue(s,l,'offer',t); return {ok:true,state:l.state,expiresAt:l.until};
      }); wake(a.peerDeviceId); return r;
    },
    async prepareAccept(args) {
      const a=tuple(args); return edit((s,t)=>{
        requirePair(a.peerDeviceId);const m=guard(s,a,args,t,'prepare');if(m)insist(m.role==='windows','mail_meet_invalid');
        if(m?.reuse) {insist(m.stage==='invited','mail_no_invitation');return {ok:true,offerId:m.offerId,expiresAt:m.expiresAt,reuse:true,approvalId:m.reuse};}
        const l=pending(s,a,m?.offerId,t);if(m)m.freshOpened=true;return {ok:true,offerId:l.link,expiresAt:l.until};
      });
    },
    async accept(args) {
      const a=tuple(args); insist(validUuid(args.offerId));
      const r=await edit((s,t)=>{
        requirePair(a.peerDeviceId);const m=guard(s,a,args,t);if(m)insist(m.role==='windows','mail_meet_invalid');
        if(m?.reuse) {
          insist(m.stage==='invited'&&args.approvalId===m.reuse,'mail_no_invitation');
          putMeet(s,m,'approved',t);m.stage='confirming';return {ok:true,state:'confirming'};
        }
        insist(args.approvalId===undefined,'mail_no_invitation');const l=pending(s,a,args.offerId,t);insist(!l.setup||l.setup===m?.nonce,'mail_link_pending');
        if(m)l.setup=m.nonce;l.state='confirming';queue(s,l,'accept',t);return {ok:true,state:l.state};
      });
      wake(a.peerDeviceId);return r;
    },
    async close(args) {
      const a=tuple(args);const r=await edit((s,t)=>{
        const m=guard(s,a,args,t);if(m?.reuse){stopMeet(s,m,t);return {ok:true,state:'linked'};}
        const l=linkOf(s,a);if (!l) return {ok:true,state:'closed'};
        remove(s,l);if(s.out.length<CAP.out)queue(s,l,'close',t);return {ok:true,state:'closed'};
      });wake(a.peerDeviceId);return r;
    },
    async send(args) {
      const a=tuple(args);insist(validText(args.text));
      const r=await edit((s,t)=>{
        requirePair(a.peerDeviceId);const m=guard(s,a,args,t);const l=linked(s,a),requestId=randomUUID();
        if(m?.reuse)insist(m.stage==='linked','mail_not_linked');
        if (args.probeExpected!==undefined)insist(m&&validText(args.probeExpected)&&Buffer.byteLength(args.probeExpected)<=256,'mail_probe_invalid');
        insist(s.requests.filter(x=>x.link===l.link&&x.direction==='out'&&['queued','waiting'].includes(x.stage)&&x.transitUntil>t).length<8,'mail_capacity');
        queue(s,l,'question',t,{request:requestId,text:args.text});
        track(s,l,{direction:'out',wireId:requestId,handle:requestId,stage:'queued',transitUntil:t+TRANSIT,...(args.probeExpected!==undefined&&{probeExpected:args.probeExpected})},t);
        if(m) {m.spent=true;delete l.setup;}
        return {ok:true,requestId,status:'queued'};
      }); wake(a.peerDeviceId);return r;
    },
    async reply({localSessionId,requestId,text}) {
      insist(validId(localSessionId)&&validUuid(requestId)&&validText(text));
      const peer=await edit((s,t)=>{
        const r=s.requests.find(x=>x.direction==='in'&&x.localSessionId===localSessionId&&x.handle===requestId&&['admitting','received'].includes(x.stage));
        insist(r,'mail_request_unavailable'); const l=linked(s,r);insist(l.link===r.link,'mail_closed');
        queue(s,l,'reply',t,{request:r.wireId,text});r.stage='answered';return r.peerDeviceId;
      }); wake(peer);return {ok:true,status:'queued',requestId};
    },
    async activePeers() { return existsSync(path.join(dir,'agent-mail','mail.sqlite')) ? edit((s,t)=>[...new Set([...s.links,...s.out,...s.meets.filter(m=>m.boot===boot&&m.expiresAt>t&&!m.spent&&!m.stopped&&m.gen===generation(m.peerDeviceId))].map(x=>x.peerDeviceId))]) : []; },
    async outbound(peer,expectedGeneration) { return edit(s=>{if(expectedGeneration!==undefined)insist(requirePair(peer)===expectedGeneration,'mail_unpaired');return s.out.filter(x=>x.peerDeviceId===peer).slice(0,2).map(x=>x.frame);}); },
    async ack(peer,ids,expectedGeneration) {
      insist(Array.isArray(ids)&&ids.length<=8&&ids.every(validUuid));
      return edit(s=>{if(expectedGeneration!==undefined)insist(requirePair(peer)===expectedGeneration,'mail_unpaired');s.out=s.out.filter(x=>{
        if (x.peerDeviceId!==peer||!ids.includes(x.frame.id)) return true;
        if (x.frame.kind==='question') {const r=s.requests.find(r=>r.peerDeviceId===peer&&r.link===x.frame.link&&r.direction==='out'&&r.wireId===x.frame.request);if(r?.stage==='queued')r.stage='waiting';}
        return false;
      });});
    },
    async receive(peer,frames,expectedGeneration) {
      insist(validId(peer)&&Array.isArray(frames)&&frames.length<=2);
      // An outbound poll and an inbound exchange can race for the same device. Do not
      // acknowledge a duplicate until the previous admission's busy/terminal status is known.
      const prior=receiving.get(peer)??Promise.resolve();
      const run=prior.catch(()=>{}).then(()=>consume(peer,frames,expectedGeneration));receiving.set(peer,run);
      try{return await run;}finally{if(receiving.get(peer)===run)receiving.delete(peer);}
    },
  };
  async function consume(peer,frames,expectedGeneration) {
      insist(validId(peer)&&Array.isArray(frames)&&frames.length<=2);
      const ack=[];
      for (const f of frames) {
        insist(validUuid(f?.id));
        const planned=await edit((s,t)=>{
          const gen=requirePair(peer);
          if(expectedGeneration!==undefined)insist(gen===expectedGeneration,'mail_unpaired');
          if (f.kind==='meet') {onMeet(s,f,peer,gen,t);return null;} // never a session route
          if (!frameValid(f,t)) return null;
          const a={localSessionId:f.to,remoteSessionId:f.from,peerDeviceId:peer};
          const l=linkOf(s,a);
          if (s.seen.some(x=>x.peerDeviceId===peer&&x.id===f.id)) return null;
           if(f.kind==='offer'&&!l) {
             if(s.links.some(x=>x.link===f.link))return null;
             if (s.links.length>=CAP.links||s.links.filter(x=>x.peerDeviceId===peer&&x.state==='invited').length>=12)return null;
             const m=s.meets.find(x=>x.offerId===f.link);
             if (m&&(m.role!=='windows'||m.peerDeviceId!==peer||m.gen!==gen||m.boot!==boot||m.expiresAt<=t||m.stopped||m.spent||m.freshOpened||m.reuse||m.localSessionId!==f.to||(m.remoteSessionId&&m.remoteSessionId!==f.from)))return null;
             if(m)m.freshOpened=true;
             s.links.push({...a,gen,state:'invited',link:f.link,until:Math.min(t+OFFER,f.at+OFFER),...(m&&{setup:m.nonce})});
          } else if (l?.link!==f.link) return null;
          else if (f.kind==='close') remove(s,l);
          else if (f.kind==='accept'&&l.state==='offered') {l.state='linked';delete l.until;queue(s,l,'ready',t);}
          else if (f.kind==='ready'&&l.state==='confirming') {l.state='linked';delete l.until;}
          else if (l.state==='linked'&&(isQuestion(f.kind)||f.kind==='unavailable')) {
            let req=s.requests.find(x=>matches(x,a)&&x.link===l.link&&x.wireId===f.request&&x.direction===(f.kind==='question'?'in':'out'));
             if (f.kind==='question') {
               if (req) return null;
               // A linked device may address this chat, but cannot create an
               // unbounded burst of paid model turns, even across its links.
               if(s.requests.filter(x=>x.direction==='in'&&x.localSessionId===f.to&&x.createdAt>t-60_000).length>=12){
                 if(s.out.length<CAP.out)queue(s,l,'unavailable',t,{request:f.request});return null;
               }
               const handle=randomUUID();track(s,l,{direction:'in',handle,wireId:f.request,stage:'admitting',createdAt:t},t);
              req=s.requests.at(-1);
            } else {
              if (!req||!['queued','waiting'].includes(req.stage)) return null;
               req.stage=f.kind==='reply'||req.probeExpected?'admitting':'unavailable';
            }
             if(isQuestion(f.kind)||req?.probeExpected) {
              insist(s.seen.length<CAP.seen,'mail_capacity');
              s.seen.push({peerDeviceId:peer,gen,id:f.id,until:f.at+ttl(f.kind)+CLOCK});
               const probeResult=req.probeExpected?(f.kind==='reply'&&f.text.trim()===req.probeExpected?'passed':'failed'):null;
               const text=!probeResult?f.text:f.kind==='unavailable'?'双向自检｜本方向失败：对端未能处理本次自检。':probeResult==='passed'?`双向自检｜本方向通过：${req.probeExpected}`:'双向自检｜本方向失败：对端回信与本次校验值不符。';
               return {gen,handle:req.handle,session:f.to,payload:{kind:f.kind==='unavailable'?'reply':f.kind,requestId:req.handle,text,peerDeviceId:peer,peerSessionId:f.from,...(probeResult&&{probeResult})}};
            }
          }
          insist(s.seen.length<CAP.seen,'mail_capacity');
          s.seen.push({peerDeviceId:peer,gen,id:f.id,until:f.at+ttl(f.kind)+CLOCK});return null;
        });
        if (planned) {
          let failure;
          try {
            insist(!signal?.aborted&&generation(peer)===planned.gen,'mail_closed');
            const stillAuthorized=()=>!signal?.aborted&&generation(peer)===planned.gen&&storage(dir,sqlite,s=>
              s.links.some(x=>x.localSessionId===f.to&&x.remoteSessionId===f.from&&x.peerDeviceId===peer&&x.link===f.link&&x.gen===planned.gen&&x.state==='linked'));
            const unanswered=async()=>{
              if(f.kind!=='question'||signal?.aborted||generation(peer)!==planned.gen)return;
              const queued=await edit((s,t)=>{
                const r=s.requests.find(x=>x.peerDeviceId===peer&&x.gen===planned.gen&&x.localSessionId===f.to&&x.handle===planned.handle&&x.link===f.link&&x.direction==='in');
                const l=r&&linkOf(s,r);
                if(!l||l.state!=='linked'||l.link!==r.link||!['admitting','received'].includes(r.stage))return false;
                r.stage='unavailable';queue(s,l,'unavailable',t,{request:r.wireId});return true;
              });if(queued)wake(peer);
            };
            await deliver(planned.session,planned.payload,stillAuthorized,unanswered);
          } catch(err) {failure=err?.code==='mail_session_busy'?'busy':'unavailable';}
          const retry=await edit((s,t)=>{
            const r=s.requests.find(x=>x.handle===planned.handle&&x.direction===(f.kind==='question'?'in':'out'));
            if (!r||r.stage!=='admitting') return false;
            const l=linkOf(s,r);
            if (!l||l.link!==f.link||l.state!=='linked') return false;
            if(failure==='busy') {
              // Only this error is guaranteed to precede all inbox effects. Other uncertain
              // outcomes stay claimed, including a crash between admission and completion.
              if(f.kind==='question')s.requests=s.requests.filter(x=>x!==r);else r.stage='waiting';
              s.seen=s.seen.filter(x=>x.peerDeviceId!==peer||x.id!==f.id);return true;
            }
             r.stage=failure||f.kind==='unavailable'?'unavailable':f.kind==='question'?'received':'replied';
            if (failure&&f.kind==='question') queue(s,l,'unavailable',t,{request:f.request}); return false;
          });
          if(retry) break;
        }
        ack.push(f.id);
      }
      return ack;
  }
  return self;
}
