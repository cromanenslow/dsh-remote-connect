import { createHash } from 'node:crypto';

// Sender-side, memory-only backoff for one narrow case: the peer did not negotiate
// sessionChunks and an unchanged >= 1 MiB session keeps failing on a slow link.
// Nothing is marked synced; an automatic round is only told to skip one action.
// Any fingerprint change (content, target, attachments, capability, peer) misses
// the map, so the next attempt runs at once. Nothing is persisted.
const MIN_BYTES = 1024 * 1024;
const WAITS = [15 * 60_000, 30 * 60_000, 60 * 60_000];
const MAX_ENTRIES = 256;
const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const validBase = (x) => Number.isSafeInteger(x?.eventCount) && x.eventCount >= 0 && typeof x?.contentHash === 'string' && /^[a-f0-9]{64}$/.test(x.contentHash);
const meta = (x) => x ? [x.contentHash ?? null, x.eventCount ?? null, x.logBytes ?? null, x.workspaceListed ?? null, x.pinned ?? null, x.archived ?? null, x.active ?? null] : null;
const sorted = (a) => Array.isArray(a) ? [...a].sort() : null;
const attachState = (x) => x?.attachments ? [sorted(x.attachments.available), sorted(x.attachments.absent)] : null;
const baseOf = (peer, action) => [peer?.id ?? null, peer?.deviceId ?? null, peer?.url ?? null, action?.id ?? null, action?.direction ?? null, action?.kind ?? null, action?.key ?? null];

// Descriptor sizes are a fallback only for complete logs. A divergent log can
// negotiate delta but actually send a full payload; measure that wire body too.
function eligible(peer, info, action) {
  if (!peer?.id || typeof peer.deviceId !== 'string' || !peer.deviceId || peer.deviceId !== info?.deviceId || info.sessionChunks) return false;
  return (action?.kind === 'sessions' || action?.kind === 'attachments') && action.id && action.direction;
}
function fingerprint(peer, info, action) {
  return sha([baseOf(peer, action), meta(action.item), meta(action.target), attachState(action.item), attachState(action.target),
    [Boolean(info.sessionChunks), Boolean(info.sessionDelta), Boolean(info.attachmentSync)]]);
}
export function createLegacyBackoff({ now = () => Date.now() } = {}) {
  const clock = typeof now === 'function' ? now : () => Date.now();
  const entries = new Map(); // fingerprint -> { peerId, base, until, failures }
  const pruneExpired = (t) => { for (const [fp, e] of entries) if (t >= e.until) entries.delete(fp); };
  function remaining(peer, info, action) {
    if (!entries.size || !eligible(peer, info, action)) return 0;
    const fp = fingerprint(peer, info, action), entry = entries.get(fp), t = clock();
    if (!entry || t >= entry.until) return 0; // keep expired entries: a retry that fails again must escalate
    return entry.until - t;
  }
  function failed(peer, info, action, wireBytes) {
    if (!eligible(peer, info, action)) return;
    const full = action.kind === 'sessions' && !(info.sessionDelta && validBase(action.target));
    const largeLog = full && Number.isSafeInteger(action.item?.logBytes) && action.item.logBytes >= MIN_BYTES;
    if (!largeLog && !(Number.isSafeInteger(wireBytes) && wireBytes >= MIN_BYTES)) return;
    const t = clock(), fp = fingerprint(peer, info, action), prior = entries.get(fp);
    if (!prior && entries.size >= MAX_ENTRIES) {
      pruneExpired(t);
      while (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
    }
    entries.delete(fp);
    entries.set(fp, { peerId: peer.id, base: JSON.stringify(baseOf(peer, action)), until: t + WAITS[Math.min((prior?.failures ?? 0) + 1, WAITS.length) - 1], failures: (prior?.failures ?? 0) + 1 });
  }
  function done(peer, action) {
    if (!entries.size) return;
    const base = JSON.stringify(baseOf(peer, action));
    for (const [fp, e] of entries) if (e.base === base) entries.delete(fp);
  }
  function forget(peerId) {
    if (!peerId) return;
    for (const [fp, e] of entries) if (e.peerId === peerId) entries.delete(fp);
  }
  return { remaining, failed, done, forget };
}
