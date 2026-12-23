import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim() : '';
const slug = name => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

// Bind an observation to the specific human message, not a filename, a sync
// timestamp or the arrival order of a transfer. Tokens survive log repacking.
function message(event) {
  if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return;
  const { id } = event.data;
  if (typeof id !== 'string' || !id || !Number.isSafeInteger(event.time)) return;
  return { key: hash(JSON.stringify([event.time, id])), time: event.time };
}

// Legacy hints are local, opt-in matches against a known installation. Never
// parse text supplied by users/tools, the rewritten cwd or computer nicknames.
function installation(source) {
  if (source?.kind !== 'runtime-context' || source.form !== 'snapshot' || !Array.isArray(source.sections)) return;
  const section = source.sections.find(item => item?.name === 'harness:source');
  const root = typeof section?.text === 'string' && /^Current DeepSeek Harness implementation checkout: "([^"\n]+)"\.$/.exec(section.text)?.[1];
  if (root) return hash(root.replace(/[\\/]$/, ''));
}

export function sessionFacts(header, events) {
  let first, last, environment, turn = 0, firstTurn, lastTurn;
  for (const line of events) {
    // Avoid decoding long tool results, images, stream records or transcripts.
    if (!/"type"\s*:\s*"(?:user\/message|turn\/start)"/.test(line.slice(0, 240))) continue;
    let event;
    try { event = JSON.parse(line); } catch { return {}; }
    if (event.type === 'turn/start') { turn++; environment = undefined; continue; }
    if (event.type !== 'user/message') continue;
    if (event.data?.source?.kind === 'runtime-context') {
      environment = installation(event.data.source);
      if (lastTurn === turn) last.environment = environment;
      if (firstTurn === turn) first.environment = environment;
    } else if (event.data?.source?.kind === 'user') {
      const item = message(event);
      last = { ...item, environment };
      lastTurn = turn;
      if (!first) { first = last; firstTurn = turn; }
    }
  }
  return { first: header.isSeeded || header.parentSession ? undefined : first, last, child: !!header.parentSession };
}

// This is a display directory, not a permission or routing table. Entries
// never create a peer, an access grant, or a new place to send sessions.
const maxGroup = 32;
const maxMarks = 3000;
const labelOK = v => typeof v === 'string' && !!v && v.length <= 32 && clean(v) === v;
const sessionKey = (recipient,id) => hash(JSON.stringify(['device-display',recipient,id]));
const signingBytes = packet => Buffer.from('DSH paired session display v1\0'+JSON.stringify(packet));
export function signDisplay(packet, privateKey) {
  const key = createPrivateKey({key:Buffer.from(privateKey,'base64'),type:'pkcs8',format:'der'});
  if (key.asymmetricKeyType!=='ed25519') throw Error('Unexpected display key');
  return sign(null,signingBytes(packet),key).toString('base64');
}
function pinned(packet, signature, publicKey) {
  if (typeof signature!=='string' || signature.length!==88) return false;
  try {
    const key = createPublicKey({key:Buffer.from(publicKey,'base64'),type:'spki',format:'der'});
    return key.asymmetricKeyType==='ed25519' && verify(null,signingBytes(packet),key,Buffer.from(signature,'base64'));
  } catch { return false; }
}
export function createSessionDevices({ getConfig, load, save, scan, signal }) {
  const records = new Map(), labels = new Map();
  let writes = Promise.resolve(), revision = 0, cached, inFlight, fault = false, directory;
  const rendered = new Set(), instance = randomUUID();
  let displayStamp;
  function direct() {
    const { deviceId, deviceName, peers, authorizedClients } = getConfig();
    const known = new Map([[deviceId, deviceName]]);
    for (const p of [...peers, ...authorizedClients]) {
      if (!p.bootstrap && !p.receiverBootstrap && validId(p.deviceId) && !known.has(p.deviceId)) known.set(p.deviceId, p.name);
    }
    return known;
  }
  function active() {
    const config = getConfig();
    return config.scopes?.sessions ? config.peers.filter(p => p.enabled && !p.receiverBootstrap && validId(p.deviceId)
      && config.authorizedClients.some(c => !c.bootstrap && c.deviceId === p.deviceId)) : [];
  }
  function accepts(source, pin = directory?.pin) {
    const cfg = getConfig(), peers = active();
    if (cfg.packageUpdates?.mode === 'publish' || !validId(source)) return false;
    // A public code signer cannot attest a private device directory.
    const follows = cfg.packageUpdates?.mode==='follow' && cfg.packageUpdates.transport!=='github-public';
    if (follows ? !pin || pin!==cfg.packageUpdates.publicKey : !!pin) return false;
    const chosen = cfg.packageUpdates?.sourcePeerId || cfg.pluginSync?.sourcePeerId;
    return peers.some(p => p.deviceId === source && (chosen ? p.id === chosen : follows || peers.length === 1));
  }
  function inherited() { return directory && accepts(directory.source) ? new Map(directory.members) : new Map(); }
  function devices() {
    const known = direct();
    for (const [id, label] of inherited()) if (!known.has(id)) known.set(id, label);
    return known;
  }
  function groupFor(recipient) {
    const cfg = getConfig();
    if (cfg.packageUpdates?.mode !== 'publish' || !cfg.scopes?.sessions || fault || signal.aborted) return;
    const ids = new Set([cfg.deviceId, ...active().map(p=>p.deviceId)]);
    const members = [...ids].filter(id=>labels.get(id)?.shared && labelOK(labels.get(id).label)).map(id=>[id,labels.get(id).label]);
    if (members.length > maxGroup || !members.some(([id])=>id===cfg.deviceId) || !members.some(([id])=>id===recipient)) return;
    return members;
  }
  function validMembers(members, sender) {
    return Array.isArray(members) && members.length >= 2 && members.length <= maxGroup
      && members.every(entry=>Array.isArray(entry) && entry.length===2 && validId(entry[0]) && labelOK(entry[1]))
      && new Set(members.map(([id])=>id)).size === members.length
      && members.some(([id])=>id===sender) && members.some(([id])=>id===getConfig().deviceId);
  }
  async function init() {
    try {
      const disk = await load();
      if (!disk || disk.device !== getConfig().deviceId) return;
      if (disk.version !== 1 || !Array.isArray(disk.records) || !Array.isArray(disk.labels)) throw Error();
      for (const [id, row] of disk.records) if (validId(id) && row) records.set(id, row);
      for (const [id, row] of disk.labels) if (validId(id) && row) labels.set(id, row);
      if (disk.directory && validMembers(disk.directory.members, disk.directory.source)) directory = disk.directory;
    } catch { fault = true; records.clear(); labels.clear(); }
  }
  function persist() {
    revision++;
    const rev = revision;
    writes = writes.then(async () => {
      if (fault || rev !== revision) return;
      await save({ version: 1, device: getConfig().deviceId, records: [...records], labels: [...labels], directory });
    }).catch(() => { fault = true; });
    return writes;
  }
  async function setLabel(id, label, environment, share) {
    if (!devices().has(id) || typeof label !== 'string' || clean(label).length > 32 || (environment !== undefined && environment !== null && !digest(environment))) throw Error('Invalid device label or installation');
    if (signal.aborted || fault) throw Error('Device index unavailable');
    const match = environment === undefined ? labels.get(id)?.environment : environment;
    if (match && [...labels].some(([other, row]) => other !== id && row.environment === match)) throw Error('Installation already assigned');
    // CLI and earlier clients only edit local names. Never silently publish a
    // newly typed nickname if the sender did not explicitly request sharing.
    const shared = share === undefined ? !!labels.get(id)?.shared && labels.get(id).label===clean(label) : share;
    if (typeof shared !== 'boolean' || (shared && (!clean(label) || getConfig().packageUpdates?.mode !== 'publish'
      || (id !== getConfig().deviceId && !active().some(p=>p.deviceId===id))))) throw Error('Sharing requires a named, paired device');
    labels.set(id, { label: clean(label), environment: match, shared });
    await persist();
    if (fault) throw Error('Device label could not be saved');
    return { ok: true, deviceId: id, label: clean(label), shared };
  }
  function local(id, event) {
    const item = message(event);
    if (signal.aborted || !validId(id) || !item) return;
    const row = records.get(id) ?? {};
    const mark = { key: item.key, device: getConfig().deviceId };
    // A first observed local continuation of a pre-existing chat is only a
    // candidate. The actual first event must match before we expose it.
    records.set(id, { ...row, first: row.first ?? mark, last: mark });
    return persist();
  }
  const matches = (mark, fact) => !!fact?.key && mark?.key === fact.key && validId(mark.device);
  function wire(id, facts, recipient) {
    const row = records.get(id), known = direct();
    if (!row) return;
    const out = {};
    for (const key of ['first', 'last']) {
      const mark = row[key];
      // Third-party provenance only goes to specifically selected peers.
      if (recipient && mark && mark.device!==getConfig().deviceId && mark.device!==recipient
        && !groupFor(recipient)?.some(([other])=>other===mark.device)) continue;
      if (matches(mark, facts[key]) && !mark.historical && known.has(mark.device)) out[key] = { key: mark.key, device: mark.device };
    }
    if (out.first || out.last) return out;
  }
  function received(id, facts, sender, tags, same = false) {
    if (signal.aborted || !validId(id) || !direct().has(sender) || sender === getConfig().deviceId) return;
    const prev = records.get(id) ?? {}, row = { ...prev };
    if (!same) row.via = sender;
    for (const key of ['first', 'last']) {
      const mark = tags?.[key], fact = facts[key];
      // A relay of a session is not its author. Never accept a remote claim
      // on behalf of this host or replace an observation for the same event.
      if ((matches(prev[key], fact) && !prev[key].historical) || !matches(mark, fact) || mark.historical || mark.device === getConfig().deviceId
        || !(direct().has(mark.device) || (sender === directory?.source && inherited().has(mark.device)))) continue;
      row[key] = { key: mark.key, device: mark.device };
    }
    if (row.first === prev.first && row.last === prev.last && row.via === prev.via) { if (!same) cached = null; return; }
    records.set(id, row);
    return persist();
  }
  // Only an explicitly selected private pair receives a directory. Bind each
  // hint to an actual human message already present at the destination. Do not
  // transmit environment hashes, paths, titles, content, or local-only names.
  async function packet(recipient, selected) {
    const members = groupFor(recipient);
    if (!members) return;
    const data = await view(), allowed = new Set(members.map(([id])=>id));
    if (data!==cached?.data) return;
    const markers = [];
    for (const [id,row] of Object.entries(data.rows)) {
      if (selected && !selected.has(id)) continue;
      const marks = {}, facts = cached?.facts.get(id);
      for (const k of ['first','last']) if (allowed.has(row[k]) && facts?.[k]?.key) {
        marks[k] = { device: row[k], key: facts[k].key, ...(row[`${k}Historical`] && { historical:true }) };
      }
      if (marks.first || marks.last) markers.push([sessionKey(recipient,id),marks]);
      if (markers.length===maxMarks) break;
    }
    if (JSON.stringify(groupFor(recipient)) !== JSON.stringify(members) || data.fault) return;
    return { sender:getConfig().deviceId, recipient, members, markers, issuedAt:Date.now() };
  }
  async function ingest(sender, packet, signature) {
    const { deviceId,packageUpdates } = getConfig();
    const pin = packageUpdates?.mode==='follow' && packageUpdates.transport!=='github-public' ? packageUpdates.publicKey : '';
    if (!accepts(sender,pin) || signal.aborted || fault || packet?.sender !== sender || packet.recipient !== deviceId
      || !Number.isSafeInteger(packet.issuedAt) || Math.abs(packet.issuedAt-Date.now())>600_000 || (pin && !pinned(packet,signature,pin))
      || !validMembers(packet.members,sender) || !Array.isArray(packet.markers) || packet.markers.length>maxMarks) return false;
    const members = new Map(packet.members);
    await view();
    if (!accepts(sender,pin) || signal.aborted || fault || !cached) return false;
    const next = {source:sender,members:[...members],pin};
    let changed = JSON.stringify(next)!==JSON.stringify(directory);
    directory = next;
    const ids = new Map([...cached.facts.keys()].map(id=>[sessionKey(deviceId,id),id]));
    for (const entry of packet.markers) {
      if (!Array.isArray(entry) || !digest(entry[0])) continue;
      const id = ids.get(entry[0]), marks = entry[1], facts = cached.facts.get(id);
      if (!facts || facts.child) continue;
      const row = records.get(id) ?? {};
      for (const k of ['first','last']) {
        const m = marks?.[k], fact = facts[k];
        if (!matches(m,fact) || !members.has(m.device) || (matches(row[k],fact) && !row[k].historical)) continue;
        const historical = m.historical === true;
        if (m.historical !== undefined && !historical) continue;
        if (historical && !digest(fact.environment)) continue;
        // A remote can never supply our own exact observation. A signed hint
        // is still only a guess and cannot contradict a local environment pin.
        const localPin = labels.get(deviceId)?.environment;
        if (m.device===deviceId && (!historical || (localPin ? fact.environment!==localPin : !pin))) continue;
        if (matches(row[k],fact) && row[k].device===m.device && !!row[k].historical===historical) continue;
        row[k] = {key:fact.key,device:m.device,...(historical && {historical:true,source:sender})};
        records.set(id,row); changed = true;
      }
    }
    if (changed) await persist();
    return !fault && accepts(sender);
  }
  // No browsing history or chat IDs in receipts. A positive UI result requires
  // a real sidebar component to have mounted with this directory in this run.
  function noteRendered({revision:stamp, device}) {
    if (cached?.data.confirmDisplay && stamp===cached.data.displayRevision && cached.data.devices.some(d=>d.id===device)) rendered.add(`${stamp}:${device}`);
    return {ok:true};
  }
  async function receipt(source) {
    if (directory?.source!==source || !accepts(source)) return;
    const data = await view();
    if (fault || signal.aborted || !accepts(source)) return;
    const rows = Object.values(data.rows);
    return {deviceId:data.localId, namesMatch:directory.members.every(([id,label])=>data.devices.some(d=>d.id===id && d.label===label)),
      recognized:rows.filter(r=>r.first).length, fromSource:rows.filter(r=>r.first===source).length,
      local:rows.filter(r=>r.first===data.localId).length, lastOnSource:rows.filter(r=>r.last===source).length,
      rendered:rendered.has(`${data.displayRevision}:${source}`), sidebar:data.devices.some(d=>rendered.has(`${data.displayRevision}:${d.id}`))};
  }
  async function view() {
    const known = devices(), inheritedNames = inherited(), publisher = getConfig().packageUpdates?.mode==='publish';
    const generation = JSON.stringify([revision, [...known], [...inheritedNames], publisher]);
    if (cached?.generation === generation && Date.now() < cached.until) return cached.data;
    if (inFlight) { await inFlight; return view(); }
    inFlight = (async () => {
      const identities = new Map(), names = new Map(), rows = Object.create(null), localId = getConfig().deviceId;
      for (const [id, name] of known) {
        const fingerprint = labels.get(id)?.environment;
        if (digest(fingerprint)) identities.set(fingerprint, identities.has(fingerprint) ? undefined : id);
        const s = slug(name);
        if (s && s !== 'peer' && id !== localId) names.set(s, names.has(s) ? undefined : id);
      }
      const { sessions } = await scan(), factsById = new Map();
      for (const { id, facts } of sessions) {
        if (!facts || facts.child || !validId(id)) continue;
        const row = records.get(id) ?? {};
        const fork = /-sync-([a-z0-9-]{1,40})-[a-f0-9]{12}$/.exec(id);
        const via = known.has(row.via) ? row.via : fork ? names.get(fork[1]) : undefined;
        const result = { via, fork: !!fork, time: facts.last?.time };
        for (const key of ['first', 'last']) {
          const mark = row[key], fact = facts[key];
          if (matches(mark, fact) && !mark.historical) {
            if (known.has(mark.device)) result[key] = mark.device;
          } else if (identities.get(fact?.environment)) {
            result[key] = identities.get(fact.environment);
            result[`${key}Historical`] = true;
          } else if (matches(mark,fact) && mark.historical && mark.source===directory?.source && inheritedNames.has(mark.device)) {
            result[key] = mark.device;
            result[`${key}Historical`] = true;
          }
        }
        if (Object.hasOwn(rows,id)) { rows[id] = {}; factsById.delete(id); }
        else { rows[id] = result; factsById.set(id,facts); }
      }
      const list = [...known].map(([id,name])=>({ id,name:clean(name).slice(0,80), label:clean(labels.get(id)?.label)||inheritedNames.get(id)||'',
        shared:!!labels.get(id)?.shared, inherited:inheritedNames.has(id) && !labels.get(id)?.label }));
      const confirmDisplay = inheritedNames.size>0;
      const displayRevision = hash(JSON.stringify([instance,confirmDisplay,list.map(d=>[d.id,d.label])]));
      if (displayStamp!==displayRevision) { rendered.clear(); displayStamp=displayRevision; }
      const data = { ok:true, localId, fault, rows, devices:list, publisher, displayRevision, confirmDisplay };
      cached = { data, facts:factsById, generation, until: Date.now() + 120_000 };
      return data;
    })();
    try { return await inFlight; } finally { inFlight = null; }
  }
  return { init, local, received, wire, setLabel, view, groupFor, packet, ingest, receipt, noteRendered, flush: () => writes };
}
