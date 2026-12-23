import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const id = x => typeof x === 'string' && x.length > 0 && x.length <= 128 && !/[^A-Za-z0-9_-]/u.test(x);
const uuid = x => typeof x === 'string' && x.length === 36 && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(x);
const hexCode = x => typeof x === 'string' && x.length === 32 && !/[^a-f0-9]/u.test(x);
const roleOf = p => ({ darwin:'mac', mac:'mac', macos:'mac', win32:'windows', windows:'windows' })[String(p ?? '').toLowerCase()] ?? null;
const unknownOS = p => p == null || p === '' || p === 'unknown';
const versionOK = x => typeof x === 'string' && x.length <= 96 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(x)?.[0] === x;
const errors = new Set(['mail_invalid','mail_unpaired','ambiguous-target','mail_platform_mismatch','mail_setup_busy','mail_meet_unavailable',
  'mail_setup_timeout','mail_setup_cancelled','mail_version_unverified','mail_update_unavailable','mail_update_required','mail_session_ineligible',
  'stale-turn','mail_link_pending','mail_link_changed','mail_already_linked','mail_no_invitation','rejected','mail_unavailable']);
const failure = code => Object.assign(new Error(code), {code});
const requireThat = (condition, code) => { if (!condition) throw failure(code); };
const generationOK = x => typeof x === 'string' && x.length > 0 && x.length <= 256;

function candidates(rows, me, role) {
  requireThat(Array.isArray(rows) && rows.length <= 1024 && rows.every(x=>id(x?.deviceId) && x.deviceId !== me && generationOK(x.generation))
    && new Set(rows.map(x=>x.deviceId)).size === rows.length,'mail_unpaired');
  const other = role === 'mac' ? 'windows' : 'mac';
  const set = rows.filter(x=>roleOf(x.platform) === other || unknownOS(x.platform));
  requireThat(set.length > 0,'mail_unpaired');
  requireThat(set.length <= 8,'ambiguous-target');
  // No last-seen time, hostname guessing, or ordering as a tiebreaker. Even
  // an OS-unknown peer has to run the *opposite* OS-checked owner command.
  return new Map(set.map(({deviceId,generation})=>[deviceId,generation]));
}

// A hung approval provider or update source must not hold an owner turn open.
// Mutating methods also receive this signal to check at their commit point.
function bounded(signal, operation) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>{signal.throwIfAborted();return operation();}).then(resolve,reject)
      .finally(()=>signal.removeEventListener('abort',abort));
  });
}

// The owner turn stops at enqueue. Only a real reply in the original Session
// may complete the challenge; sendProbe is responsible for ledger annotation.
export function createMailSetup({box,identity,devices,refresh,eligible,checkVersion,sendProbe,signal:lifetime,
  timeoutMs=300_000,pollMs=2500,now=Date.now}) {
  const active=new Set(), life=new AbortController();
  async function setup(args, ctx={}) {
    const {localSessionId,role,code}=args ?? {};
    if (!id(localSessionId) || !['mac','windows'].includes(role) || !hexCode(code) || Object.keys(args).some(k=>!['localSessionId','role','code'].includes(k))) return {ok:false,status:'mail_invalid'};
    if (active.has(localSessionId) || active.size >= 16) return {ok:false,status:'mail_setup_busy'};
    active.add(localSessionId);
    const clock=new AbortController(), signal=AbortSignal.any([life.signal,clock.signal,...(lifetime?[lifetime]:[]),...(ctx.signal?[ctx.signal]:[])]);
    const deadline=setTimeout(()=>clock.abort(failure('mail_setup_timeout')),Math.min(300_000,Math.max(1,timeoutMs)));
    const run=f=>bounded(signal,f), handles=new Map(), flights=new Set(), lastRefresh=new Map();
    let keep;
    const cancel = async entry => {
      // Never substitute tuple-only close: it might close a later, unrelated
      // link. A consumed claim is immutable even if the send result was lost.
      try { await bounded(AbortSignal.timeout(1200),()=>box.cancelMeet(entry)); } catch { /* TTL/replay reservations remain */ }
    };
    try {
      const direct = async()=>{
        requireThat(await run(()=>ctx.check()) === true,'stale-turn');
        requireThat(await run(()=>eligible(localSessionId)) === true,'mail_session_ineligible');
      };
      await direct();
      const me=await run(identity);
      requireThat(id(me?.deviceId) && roleOf(me.platform) === role,'mail_platform_mismatch');
      const peers=candidates(await run(devices),me.deviceId,role);
      let version;
      try {version=await run(()=>checkVersion({signal}));} catch {throw failure('mail_update_unavailable');}
      requireThat(version?.ok === true && ['current','publisher','local-compatible'].includes(version.status) && versionOK(version.version),
        version?.status === 'mail_update_required' ? 'mail_update_required' : 'mail_update_unavailable');
      const authority=async()=>{
        await direct();
        const ids=candidates(await run(devices),me.deviceId,role);
        const self=await run(identity);
        requireThat(self?.deviceId===me.deviceId && roleOf(self.platform)===role,'mail_platform_mismatch');
        requireThat(ids.size===peers.size && [...peers].every(([d,g])=>ids.get(d)===g),'mail_link_changed');
      };
      const pump=()=>{
        const at=performance.now();
        for (const peer of peers.keys()) if (!signal.aborted && !flights.has(peer) && at-(lastRefresh.get(peer)??-Infinity)>=pollMs) {
          lastRefresh.set(peer,at);
          flights.add(peer);
          // Incoming-only peers can make progress via their own poll. Never
          // wait for an unrelated, offline paired machine's network timeout.
          Promise.resolve().then(()=>{if(!signal.aborted)return refresh(peer);}).catch(()=>{}).finally(()=>flights.delete(peer));
        }
      };
      const wait=()=>run(()=>pause(Math.max(1,pollMs),undefined,{signal}));
      let pinned;
      const scan=async()=>{
        await authority();
        const matches=[];
        for (const [peerDeviceId,expectedGeneration] of peers) {
          const prior=handles.get(peerDeviceId), initial={localSessionId,peerDeviceId,expectedGeneration};
          const m=await run(async()=>{
            const v=await box.meet({...initial,code,role,signal,...(prior && {meetId:prior.meetId})});
            // If the owner cancelled just as registration returned, we still
            // know the one local handle to retire (no cleanup by public IDs).
            if (!prior && uuid(v?.meetId) && v.peerDeviceId===peerDeviceId) {
              const entry={...initial,meetId:v.meetId};
              if (signal.aborted) await cancel(entry); else handles.set(peerDeviceId,entry);
            }
            return v;
          });
          requireThat(uuid(m?.meetId) && m.peerDeviceId===peerDeviceId && m.meetId===handles.get(peerDeviceId)?.meetId,'mail_link_changed');
          if (m.remoteSessionId != null || m.offerId != null) {
            requireThat(id(m.remoteSessionId) && uuid(m.offerId),'mail_link_changed');
            matches.push({...handles.get(peerDeviceId),remoteSessionId:m.remoteSessionId,offerId:m.offerId,signal});
          }
        }
        requireThat(matches.length<=1,'ambiguous-target');
        const one=matches[0];
        if (pinned) requireThat(one && ['peerDeviceId','remoteSessionId','meetId','offerId'].every(k=>one[k]===pinned[k]),'mail_link_changed');
        pump();return one;
      };
      while (!(pinned=await scan())) await wait();
      // At least two separate exchange windows before making an invitation;
      // every subsequent scan still checks *all* bounded candidates.
      await wait();await scan();
      const t=pinned;
      if (role==='mac') {
        const o=await run(()=>box.offer(t));
        requireThat(o?.ok===true && o.state==='offered','mail_link_pending');
      } else {
        let plan;
        const readPlan=()=>run(()=>box.prepareAccept(t));
        while (!plan) {
          try {plan=await readPlan();requireThat(plan?.ok===true,'mail_link_changed');}
          catch(e) {if(e.code!=='mail_no_invitation')throw e;await wait();await scan();}
        }
        const {offerId,expiresAt,reuse,approvalId}=plan;
        requireThat(offerId===t.offerId && Number.isSafeInteger(expiresAt) && expiresAt>now(),'mail_link_changed');
        requireThat(reuse===true ? uuid(approvalId) && approvalId!==offerId : reuse===undefined && approvalId===undefined,'mail_link_changed');
        const existing=reuse?{reuse,approvalId}:{};
        await scan();
        const approved=await run(()=>ctx.approve(Object.freeze({localDeviceId:me.deviceId,localSessionId,peerDeviceId:t.peerDeviceId,
          remoteSessionId:t.remoteSessionId,offerId,expiresAt,...existing,generation:createHash('sha256').update(t.expectedGeneration).digest('hex'),signal})));
        requireThat(approved===true,'rejected');
        await scan();
        const current=await readPlan();
        requireThat(current?.ok===true && current.offerId===offerId && current.expiresAt===expiresAt && expiresAt>now()
          && current.reuse===reuse && current.approvalId===approvalId,'mail_link_changed');
        const a=await run(()=>box.accept(reuse?{...t,approvalId}:t));
        requireThat(a?.ok===true && a.state==='confirming','mail_link_changed');
      }
      for (;;) {
        await scan();
        const state=await run(()=>box.status(t));
        const links=state?.links?.filter(x=>x.peerDeviceId===t.peerDeviceId && x.remoteSessionId===t.remoteSessionId);
        requireThat(state?.ok===true && links?.length===1,'mail_link_changed');
        if (links[0].state==='linked') break;
        requireThat(links[0].state===(role==='mac'?'offered':'confirming'),'mail_link_changed');await wait();
      }
      await scan();
      const [a,b]=role==='mac'?['Mac','Windows']:['Windows','Mac'];
      const challenge=randomBytes(8).toString('hex');
      const expected=`${b} 已收到 ${a} 的问题，校验码：${challenge}。`;
      const question=`会话连通自检（${a} → ${b}，校验码：${challenge}）。你能在本会话看到这条问题吗？如果能，请回复：${expected}`;
      const sent=await run(()=>sendProbe(t,question,expected));
      requireThat(sent?.ok===true && sent.status==='queued' && uuid(sent.requestId),'mail_unavailable');
      keep=t.peerDeviceId;
      return {ok:true,status:'linked-probe-queued',localSessionId,peerDeviceId:t.peerDeviceId,remoteSessionId:t.remoteSessionId,version:version.version,requestId:sent.requestId};
    } catch(e) {
      const code=e?.code==='mail_meet_invalid'?'mail_invalid':e?.code;
      return {ok:false,status:signal.aborted ? (clock.signal.aborted?'mail_setup_timeout':'mail_setup_cancelled') : errors.has(code)?code:'mail_unavailable'};
    } finally {
      clearTimeout(deadline);
      await Promise.all([...handles.values()].filter(h=>h.peerDeviceId!==keep).map(cancel));
      active.delete(localSessionId);
    }
  }
  return { setup, dispose:()=>life.abort() };
}
