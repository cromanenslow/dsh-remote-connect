// The sync bearer is never a mail authorization header. Use a separate, mutually
// authenticated envelope, with no plaintext frames even on a stale peer IP.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

const ROUTE = '/sync/v1/mail/exchange';
export const MAIL_WIRE_LIMIT = 64 * 1024;
const id = x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const uuid = x => typeof x === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(x);
const deny = () => Object.assign(new Error('Mail exchange unavailable'), {statusCode:403});
const fields = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k=>Object.hasOwn(o,k));
const hotLimit = 8;
const windowMs = 3 * 60_000;

// No DNS, proxies, URL paths, callback targets, redirects, or loopback.
export function mailOrigin(value) {
  try {
    const u = new URL(value);
    if (!['https:','http:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    const host = u.hostname.replace(/^\[|\]$/g,'');
    const parts = host.split('.').map(Number);
    if (!(isIP(host) === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] < 128) && !(isIP(host) === 6 && host.startsWith('fd7a:115c:a1e0:'))) return null;
    return u.origin;
  } catch { return null; }
}
function secret(token,role,from,to) {
  return createHmac('sha256',token).update(JSON.stringify(['dsh/mail/aead/v1',role,from,to])).digest();
}
function aad(role,from,to,at,nonce,request) {
  return Buffer.from(JSON.stringify(['dsh/mail/v1',role,from,to,at,nonce,request]));
}
function seal(token,role,from,to,payload,request='') {
  const iv = randomBytes(12), nonce = iv.toString('hex'), at = Date.now();
  const cipher = createCipheriv('aes-256-gcm',secret(token,role,from,to),iv);
  cipher.setAAD(aad(role,from,to,at,nonce,request));
  const data = Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64url');
  const envelope = {v:1,from,to,at,nonce,data};
  if (Buffer.byteLength(JSON.stringify(envelope)) > MAIL_WIRE_LIMIT) throw deny();
  return envelope;
}
function open(token,role,from,to,e,request='') {
  if (!fields(e,['v','from','to','at','nonce','data']) || e.v !== 1 || e.from !== from || e.to !== to || !id(from) || !id(to) || from === to
      || !Number.isSafeInteger(e.at) || Math.abs(Date.now()-e.at) > windowMs || typeof e.nonce !== 'string' || !/^[0-9a-f]{24}$/.test(e.nonce)
      || typeof e.data !== 'string' || e.data.length > MAIL_WIRE_LIMIT || !/^[A-Za-z0-9_-]+$/.test(e.data)) throw deny();
  try {
    const raw = Buffer.from(e.data,'base64url');
    if (raw.length < 16) throw deny();
    const cipher = createDecipheriv('aes-256-gcm',secret(token,role,from,to),Buffer.from(e.nonce,'hex'));
    cipher.setAAD(aad(role,from,to,e.at,e.nonce,request)); cipher.setAuthTag(raw.subarray(-16));
    const payload = JSON.parse(Buffer.concat([cipher.update(raw.subarray(0,-16)),cipher.final()]));
    if (!fields(payload,['frames','acks']) || !Array.isArray(payload.frames) || payload.frames.length > 2 || !Array.isArray(payload.acks) || payload.acks.length > 2 || !payload.acks.every(uuid)) throw deny();
    return payload;
  } catch { throw deny(); }
}

export function createMailTransport({self, grant, devices, box, inboundIdentity, outboundIdentity, readJson, signal, fetcher=fetch}) {
  const busy = new Set(), flights = new Map(), pendingAcks = new Map(), seen = new Map(), kicks = new Map(), local = new Map();
  let timer, activeCursor = 0, reading = 0;
  const valid = (peer,g) => { if (!g || signal.aborted || grant(peer)?.generation !== g.generation) throw deny(); };
  // Both ordinary computers may poll simultaneously. A retry must never see
  // the other leg's tentative replay reservation and ACK a still-busy inbox.
  function apply(peer,g,payload) {
    const prev = local.get(peer) || Promise.resolve();
    const next = prev.catch(()=>{}).then(async()=>{
      valid(peer,g); if (payload.acks.length) await box.ack(peer,payload.acks,g.generation);
      valid(peer,g); return payload.frames.length ? box.receive(peer,payload.frames,g.generation) : [];
    });
    local.set(peer,next);
    return next.finally(()=>{if (local.get(peer)===next) local.delete(peer);});
  }
  async function inbound(req) {
    if (reading >= hotLimit || req.url !== ROUTE || req.method !== 'POST' || req.headers.origin !== undefined || req.headers.authorization !== undefined
        || req.headers['sec-fetch-site'] !== undefined || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw deny();
    reading++;
    try {
      const deadline = setTimeout(()=>req.destroy?.(),8000); deadline.unref?.();
      let e;
      try { e=await readJson(req,MAIL_WIRE_LIMIT); } finally { clearTimeout(deadline); }
      const peer = e.from, g = id(peer) && grant(peer);
      if (!g?.incoming || busy.has(peer)) throw deny();
      const payload = open(g.incoming,'req',peer,self(),e);
      busy.add(peer);
      try {
        const key = `${peer}:${e.nonce}`;
        for (const [k,until] of seen) if (until < Date.now()) seen.delete(k);
        if (seen.has(key) || seen.size >= 4096) throw deny();
        if (!await inboundIdentity(req,g)) throw deny();
        valid(peer,g); seen.set(key,e.at + windowMs);
        const acks = await apply(peer,g,payload); valid(peer,g);
        const frames = await box.outbound(peer,g.generation); valid(peer,g);
        return seal(g.incoming,'res',self(),peer,{acks,frames},e.nonce);
      } finally { busy.delete(peer); }
    } catch { throw deny(); } finally { reading--; }
  }
  async function exchange(peer,g) {
    valid(peer,g);
    const origin = mailOrigin(g.url);
    if (!g.outgoing || !origin) return {ok:true,polled:false};
    if (!await outboundIdentity(origin,g)) throw deny();
    valid(peer,g);
    const frames = await box.outbound(peer,g.generation); valid(peer,g);
    const pending = pendingAcks.get(peer);
    const acks = pending?.generation === g.generation ? pending.ids : [];
    const e = seal(g.outgoing,'req',self(),peer,{frames,acks});
    const res = await fetcher(origin + ROUTE,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(e),
      signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
    if (!res.ok || res.redirected || Number(res.headers.get('content-length')) > MAIL_WIRE_LIMIT) { await res.body?.cancel().catch(()=>{}); throw deny(); }
    const reply = open(g.outgoing,'res',peer,self(),await readJson(res.body || [],MAIL_WIRE_LIMIT),e.nonce);
    valid(peer,g);
    if (reply.acks.some(ack=>!frames.some(frame=>frame.id===ack))) throw deny();
    const consumed = await apply(peer,g,reply); valid(peer,g);
    if (consumed.length) pendingAcks.set(peer,{generation:g.generation,ids:consumed}); else pendingAcks.delete(peer);
    return {ok:true,polled:true};
  }
  function refresh(peer) {
    if (flights.has(peer)) return flights.get(peer);
    if (signal.aborted || !id(peer) || flights.size >= hotLimit) return Promise.resolve({ok:false,polled:false});
    const g = grant(peer);
    if (!g) return Promise.resolve({ok:false,polled:false});
    const p = exchange(peer,g).catch(()=>({ok:false,polled:false})).finally(()=>flights.delete(peer));
    flights.set(peer,p); return p;
  }
  function kick(peer) {
    if (!id(peer) || signal.aborted || kicks.has(peer) || kicks.size >= 64) return;
    kicks.set(peer,setTimeout(()=>{ kicks.delete(peer); void refresh(peer); },50)); kicks.get(peer).unref?.();
  }
  async function tick() {
    if (signal.aborted) return;
    try {
      const candidates = devices().map(d=>d.deviceId).filter(p=>grant(p)?.outgoing);
      const active = new Set(candidates.length ? await box.activePeers() : []);
      for (const p of pendingAcks.keys()) if (grant(p)) active.add(p); else pendingAcks.delete(p);
      // An idle profile never probes existing peers. The first invitation on
      // an outgoing-only device is fetched only on a local status/accept action.
      const ids = [...active].filter(p=>candidates.includes(p));
      const batch = Array.from({length:Math.min(hotLimit,ids.length)},(_,i)=>ids[(activeCursor+i)%ids.length]);
      if (ids.length) activeCursor=(activeCursor+batch.length)%ids.length;
      await Promise.all(batch.map(refresh));
    } catch { /* No capability, or local storage temporarily unavailable. */ }
    if (!signal.aborted) { timer=setTimeout(tick,5000); timer.unref?.(); }
  }
  function start() { if (!timer && !signal.aborted) { timer=setTimeout(tick,5000); timer.unref?.(); } }
  signal.addEventListener('abort',()=>{clearTimeout(timer); for (const t of kicks.values()) clearTimeout(t); kicks.clear(); pendingAcks.clear(); seen.clear();},{once:true});
  return {inbound,refresh,kick,start};
}
