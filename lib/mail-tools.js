// A mailbox address is public routing metadata, not a credential. Authority comes
// from a fresh local owner submission (and, on accept, the native approval).
import { MAIL_SOURCE_KIND } from './mail-session.js';
const TOOL = 'dsh_session_mail';
const ACTIONS = ['status', 'setup', 'offer', 'accept', 'send', 'reply', 'close'];
// Optional copy/paste instructions for an older registered tool. This is literal
// owner input, never a wildcard suffix or an agent's paraphrase of permission.
export const SETUP_GUIDE = '先只读检查本会话的 dsh_session_mail 是否支持 setup。若还不支持，请保持本轮，用无需审批的原生等待和检查工具最多等三分钟，让已配对设备通过既有信任自动完成签名升级。期间不调用旧邮件操作、不问地址、不改设置、不提前结束；支持后只调用一次 setup，连接这两个会话并自动双向自检，不代发其他消息。';
const hex = (v,n) => typeof v === 'string' && v.length === n && !/[^a-f0-9]/u.test(v);
const setupInstruction = (text,{role,code}) => {
  const cmd=`会话直连自检 ${role==='windows'?'Windows':'Mac'} ${code}`;
  return text === cmd || text === cmd+'\n'+SETUP_GUIDE || text === cmd+'\r\n'+SETUP_GUIDE;
};
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const id = value => typeof value === 'string' && ID.exec(value)?.[0] === value;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeName = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.exec(value)?.[0] === value;
const validText = value => typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 4096 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value);
const fail = status => ({ ok: false, status });
const ERROR_CODES = new Set(['mail_invalid', 'mail_unpaired', 'mail_no_invitation', 'mail_link_pending', 'mail_not_linked', 'mail_closed', 'mail_request_unavailable', 'mail_capacity', 'mail_storage', 'mail_unavailable']);
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
// A hot replacement of the plugin must not reset an already-used human turn.
// Key by the actual live Session object (not caller-supplied, reusable IDs).
const calls = globalThis[Symbol.for('@local/dsh-cross-sync/mail-tool-admissions/v1')] ??= {busy:new WeakSet(),spent:new WeakMap()};

function validArgs(a) {
  if (!record(a) || !Object.hasOwn(a, 'action') || !ACTIONS.includes(a.action)) return false;
  if (a.action === 'setup') return Reflect.ownKeys(a).length === 3 && Object.hasOwn(a,'code') && Object.hasOwn(a,'role')
    && hex(a.code,32) && ['windows','mac'].includes(a.role);
  const fields = { status: ['peerDeviceId'], offer: ['peerDeviceId','remoteSessionId'], accept: ['peerDeviceId','remoteSessionId'], close: ['peerDeviceId','remoteSessionId'], send: ['peerDeviceId','remoteSessionId','text'], reply: ['requestId','text'] }[a.action];
  if (!Reflect.ownKeys(a).every(k => k === 'action' || fields.includes(k))) return false;
  if (!fields.every(k => !Object.hasOwn(a,k) || (k === 'text' ? validText(a[k]) : id(a[k])))) return false;
  if (a.action === 'reply') return id(a.requestId) && validText(a.text);
  if (a.action === 'offer') return id(a.peerDeviceId) && id(a.remoteSessionId);
  return a.action !== 'send' || validText(a.text);
}

// Only inert Harness notices may accompany an owner command. Unknown, delegated,
// scheduled, retry or mail input must not inherit an earlier human's authority.
const NOTICES = new Set(['runtime-context','working-directory','model-selection','action-cards','user-approval','tool-registry','todo-reminder','ptc-mode','cua-held-inputs','cua-inputs-released','plan-mode','timeline-priority','cordis-host-runner']);
const inert = s => NOTICES.has(s?.kind) || (s?.kind==='time-context' && s.form==='snapshot')
  || (s?.kind==='skill-catalog' && s.form==='catalog') || (s?.kind==='agent-instructions' && s.form==='instructions');
function setupReadOnlyCall(e) {
  if (['cordis_inspect','read','glob','grep','wait_agent','list_agents','skill','mcp__magpie-memory__memory_search'].includes(e.name)) return true;
  try {
    const action = JSON.parse(e.arguments)?.action;
    return e.name === TOOL && action === 'status' || e.name === 'dsh_cross_sync' && action === 'status'
      || e.name === 'plugin_manager' && ['list_bundles','list_plugins','list_version_exemptions'].includes(action);
  } catch { return false; }
}
async function turnProof(agents, session, callId, setup=false) {
  const open = agents.turnBoundaryOf(session)?.openTurnStartSeq, end = session.seq;
  if (!Number.isSafeInteger(open) || !Number.isSafeInteger(end) || !session.isOwnSeq(open) || end <= open || end - open > 2048) return;
  const events = await session.readEvents(open + 1, end);
  if (agents.turnBoundaryOf(session)?.openTurnStartSeq !== open || end !== session.seq || events.some(e => e.type === 'turn/end' || e.type === 'turn/start')) return;
  // Steering can be queued while the approval card is open, before it becomes
  // a model-visible user/message. Do not commit through that newer instruction.
  if (events.some(e => e.type === 'agent/inbox/spliced' && e.data?.inserted?.some(m => !inert(m?.source)))) return;
  const messages = events.filter(e => e.type === 'user/message').map(e => e.data).filter(m => !inert(m?.source));
  const asked = events.some(e => e.type === 'approval/asked' && e.data?.toolName === TOOL);
  const priorMutation = events.some(e => {
    if (e.type !== 'tool/call' || (e.data?.name === TOOL && e.data.callId === callId)) return false;
    if (setup) return !e.data || !setupReadOnlyCall(e.data);
    if (e.data?.name !== TOOL) return false;
    try { return JSON.parse(e.data.arguments)?.action !== 'status'; } catch { return true; }
  });
  if (messages.length !== 1 || messages[0]?.role !== 'user') return;
  const { source, content } = messages[0];
  if (source?.kind === MAIL_SOURCE_KIND && source.form === 'relay' && source.mailKind === 'question' && id(source.requestId) && id(source.peerDeviceId) && id(source.peerSessionId)) return {open, priorMutation, requestId:source.requestId};
  if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || !source.rpcId || source.principal !== undefined) return;
  if (setup && Object.keys(source).some(k => !['kind','rpcId','clientTimeZone'].includes(k))) return;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string' || content[0].text.length > 16384) return;
  return { open, asked, priorMutation, rpcId:source.rpcId, prompt:setup ? content[0].text : content[0].text.trim() };
}

function phrase(prompt, pattern) {
  return new RegExp(`^(?:请(?:帮我)?\\s*|please\\s+)?(?:${pattern})[。.!！]?$`, 'u').test(prompt);
}
function targetPatterns(peer, remoteSessionId) {
  const p = escape(peer), s = remoteSessionId === undefined ? '[A-Za-z0-9_-]{1,128}' : escape(remoteSessionId);
  return { zh:`(?:设备\\s*)?${p}\\s*的\\s*会话\\s*${s}`, en:`(?:device\\s+)?${p}\\s+session\\s+${s}`, address:`${p}/${s}` };
}
function instruction(action, prompt, peer, sid, generic, text) {
  // No free-form natural-language classifier on a no-card authorization path:
  // negation, quotations, examples and unrelated text must not match a command.
  const {zh,en,address} = targetPatterns(peer,sid);
  if (action === 'offer') return phrase(prompt, `连接\\s*(?:${zh}|${address})|connect (?:to )?(?:${en}|${address})`);
  if (action === 'accept') return phrase(prompt, `(?:接受|同意)\\s*(?:来自\\s*)?(?:${zh}|${address})(?:\\s*的连接(?:邀请)?)?|连接\\s*(?:${zh}|${address})|accept (?:the invitation from )?(?:${en}|${address})`) || generic && phrase(prompt, `(?:接受|同意)\\s*(?:来自\\s*)?${escape(peer)}\\s*的会话连接(?:邀请)?|(?:接受|同意)(?:这个|该)?会话连接(?:邀请)?|accept (?:the |this )?(?:session )?invitation`);
  if (action === 'close') return phrase(prompt, `(?:断开|关闭)\\s*(?:与\\s*)?(?:${zh}|${address})\\s*(?:的连接)?|disconnect (?:${en}|${address})`) || generic && phrase(prompt,'断开(?:这个|该)?会话连接|disconnect this session');
  if (action === 'send') {
    // Explicitly delegated composition, distinct from sending a quoted message.
    // The target is still checked against live links. No transcript, goal, tool
    // output or attachment is fetched/copied into the envelope by this tool.
    const delegate = `(?:与|和)\\s*(?:${zh}|${address})\\s*协作[：:]|collaborate with (?:${en}|${address}):`;
    const genericDelegate = generic ? '|(?:和|与)对方协作[：:]|collaborate with the other session:' : '';
    if (phrase(prompt, `(?:${delegate}${genericDelegate})[ \\t]*[^\\s\\x00-\\x1f][^\\r\\n\\x00-\\x1f]{0,511}`)) return true;
    // Otherwise, transmit only the literal the direct owner wrote.
    if (!prompt.endsWith(text)) return false;
    const prefix = prompt.slice(0, -text.length).trimEnd();
    return phrase(prefix, `(?:向|给)\\s*(?:${zh}|${address})\\s*(?:发送|发消息|提问)[：:]|(?:问|告诉)\\s*(?:${zh}|${address})[：:]|(?:ask|tell|send to) (?:${en}|${address}):`) || generic && phrase(prefix, '(?:问对方|告诉对方|发给对方|向对方提问)[：:]|(?:ask|tell) the other session:');
  }
  return false;
}

const shape = (type, description, more={}) => ({type,description,...more});
const STATES = ['offered','invited','confirming','linked','closed'];
const cleanDevices = rows => {
  if (!Array.isArray(rows) || rows.length > 1024 || rows.some(x => !id(x?.deviceId)) || new Set(rows.map(x=>x.deviceId)).size !== rows.length) throw new Error('devices');
  return rows.map(x => ({deviceId:x.deviceId,...(safeName(x.name) && {name:x.name})}));
};
const cleanLinks = rows => {
  if (!Array.isArray(rows) || rows.length > 2048 || rows.some(x => !id(x?.peerDeviceId) || !id(x.remoteSessionId) || !STATES.includes(x.state))) throw new Error('links');
  return rows.map(({peerDeviceId,remoteSessionId,state})=>({peerDeviceId,remoteSessionId,state}));
};
const REQUEST_STATES = ['queued','expired','waiting','admitting','received','replied','unavailable','answered'];
const cleanRequests = rows => {
  if (!Array.isArray(rows) || rows.length > 512 || rows.some(x=>!id(x?.peerDeviceId)||!id(x.remoteSessionId)||!id(x.requestId)||!['in','out'].includes(x.direction)||!REQUEST_STATES.includes(x.status))) throw new Error('requests');
  return rows.map(({peerDeviceId,remoteSessionId,requestId,direction,status})=>({peerDeviceId,remoteSessionId,requestId,direction,status}));
};

const SETUP_FAILURES = new Set([...ERROR_CODES,'ambiguous-target','mail_platform_mismatch','mail_setup_busy','mail_setup_replayed','mail_meet_unavailable',
  'mail_setup_timeout','mail_setup_cancelled','mail_version_unverified','mail_update_unavailable','mail_update_required',
  'mail_session_ineligible','stale-turn','mail_link_changed','mail_already_linked','rejected','cancelled']);
const uuid4 = x => typeof x === 'string' && x.length === 36 && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(x);
const versionTag = x => typeof x === 'string' && x.length <= 96 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(x)?.[0] === x;
async function runSetup({mail,agent,session,approval,signal:execution,callId,localSessionId,role,code,check}) {
  // Log checks at each commit are the authority. Also dismiss the native card
  // immediately on steering/cancel rather than making the user answer a stale ask.
  const owner = new AbortController(), signal = AbortSignal.any([execution,owner.signal]);
  let off, active = true, used = false, denied, granted;
  const current = async () => {
    try { return active && !signal.aborted && await check() && active && !signal.aborted; } catch { return false; }
  };
  const approve = async plan => {
    if (!active || role !== 'windows' || used) return false;
    used = true; // reserve before even the first async check, never ask twice
    const {localDeviceId,peerDeviceId,remoteSessionId,generation,offerId,expiresAt,signal:planSignal,reuse,approvalId} = plan ?? {};
    const reuseFieldsMatch = () => reuse===true
      ? Object.hasOwn(plan,'reuse') && Object.hasOwn(plan,'approvalId') && uuid4(approvalId) && approvalId!==offerId
        && plan.reuse===reuse && plan.approvalId===approvalId
      : reuse===undefined && !Object.hasOwn(plan,'reuse') && !Object.hasOwn(plan,'approvalId') && approvalId===undefined;
    const samePlan = () => plan?.localSessionId === localSessionId && plan.localDeviceId === localDeviceId && plan.peerDeviceId === peerDeviceId
      && plan.remoteSessionId === remoteSessionId && plan.generation === generation && plan.offerId === offerId && plan.expiresAt === expiresAt && plan.signal === planSignal && reuseFieldsMatch();
    const eligible = () => active && !signal.aborted && planSignal instanceof AbortSignal && !planSignal.aborted && samePlan()
      && expiresAt > Date.now() && approval.overrideOf?.(session) !== 'never';
    try {
      if (![localDeviceId,peerDeviceId,remoteSessionId].every(id) || localDeviceId === peerDeviceId || !hex(generation,64) || !uuid4(offerId)
        || !Number.isSafeInteger(expiresAt) || !eligible() || !await current() || !eligible()) return false;
      const windows = `${localDeviceId}/${localSessionId}`, mac = `${peerDeviceId}/${remoteSessionId}`;
      // Bind protocol IDs in memory, not in user-facing copy. The user only
      // needs the actual endpoints, action and duration of the grant.
      const displayReason = reuse===true ? {
        zh:`这两个会话已连接。允许 Windows 会话 ${windows} 和 Mac 会话 ${mac} 用原连接各发一个固定自检问题吗？本次不代发其他消息；拒绝不影响原连接。`,
        en:`These sessions are already linked. Allow Windows session ${windows} and Mac session ${mac} to send one fixed test question each on the existing link, and no other message? Declining leaves the existing link unchanged.`,
      } : {
        zh:`允许 Windows 会话 ${windows} 和 Mac 会话 ${mac} 建立双向文本联系，并各发一个固定自检问题吗？不会共享会话记录；以后发信仍需用户指示，任一方都可关闭连接。`,
        en:`Link Windows session ${windows} with Mac session ${mac} for two-way text and one fixed test question in each direction? No session history is shared. Future messages require local owner instructions; either side may close the link.`,
      };
      const cardSignal = AbortSignal.any([signal,planSignal,AbortSignal.timeout(Math.min(0x7fffffff, Math.max(0,expiresAt-Date.now())))]);
      const answer = await approval.request({agent,callId,toolName:TOOL,reason:displayReason.en,displayReason,signal:cardSignal});
      if (answer !== 'allowed-once') { denied = ['rejected','cancelled'].includes(answer) ? answer : 'approval-unavailable'; return false; }
      if (!await current() || !eligible() || cardSignal.aborted) { denied='stale-turn'; return false; }
      granted = {peerDeviceId,remoteSessionId};
      return true; // coordinator must revalidate this same invitation/generation before commit
    } catch { denied='approval-unavailable'; return false; }
  };
  try {
    off=agent.ctx?.on?.('session/event',(s,e)=>{
      if (s!==session || !active) return;
      if (e.type==='turn/end' || e.type==='turn/start' || (e.type==='approval/policy' && e.data?.policy==='never' && role==='windows')
        || (e.type==='user/message' && !inert(e.data?.source))
        || (e.type==='agent/inbox/spliced' && e.data?.inserted?.some(m=>!inert(m?.source)))) owner.abort();
    });
    const r = await mail.setup({localSessionId,role,code},{signal,check:current,approve});
    if (denied) return fail(denied);
    if (r?.ok !== true) return fail(SETUP_FAILURES.has(r?.status) ? r.status : 'mail_unavailable');
    if (r.status !== 'linked-probe-queued' || r.localSessionId !== localSessionId || !id(r.peerDeviceId) || !id(r.remoteSessionId)
      || !uuid4(r.requestId) || !versionTag(r.version) || role === 'windows' && (granted?.peerDeviceId !== r.peerDeviceId || granted.remoteSessionId !== r.remoteSessionId)) return fail('mail_unavailable');
    return {ok:true,status:r.status,localSessionId,peerDeviceId:r.peerDeviceId,remoteSessionId:r.remoteSessionId,requestId:r.requestId,version:r.version};
  } finally { active=false; owner.abort(); off?.(); }
}

export function createMailTool({agents, approval, mail, lifetime}) {
  if (!agents?.get || !agents?.turnBoundaryOf || !approval?.request || !mail) return;
  const {busy,spent} = calls;
  return {
    name: TOOL,
    description: 'Contact an existing chat on a paired DSH device. “会话直连自检 Windows CODE” or “会话直连自检 Mac CODE”: call setup once with only role and code. Wait for the other owner, ask one Windows Allow once, then queue a fixed test each way; queued is not answered. On mail_already_linked say “这两个会话此前已经连接；本次没有重新连接或测试，旧连接不变。” Manual alternative: “本会话地址” (status), “连接设备 DEVICE 的会话 SESSION” (offer), “接受会话连接” (accept a unique invitation). “问对方：TEXT” sends literal text. “请和对方协作：目标” delegates one composed question; with multiple links specify “与设备 DEVICE 的会话 SESSION 协作：目标”. A remote question permits only a reply to its requestId. Never send credentials, transcripts or unrelated private data. Do not retry rejected approvals or ambiguous sends.',
    timeoutMs: 360000,
    parameters: {type:'object',additionalProperties:false,required:['action'],properties:{
      action:shape('string','Mailbox operation.',{enum:ACTIONS}), peerDeviceId:shape('string','Paired device ID. Required with remoteSessionId for offer; omit both for a unique invitation/link.'), remoteSessionId:shape('string','Existing session on that peer; never a local session override.'), requestId:shape('string','Outstanding incoming question, for reply only.'), text:shape('string','Plain text (max 4096 UTF-8 bytes). Send the owner’s literal text unless explicitly delegated to compose a question; then send one relevant, minimal question.'),
      role:shape('string','setup only: local role from the owner command.',{enum:['windows','mac']}),code:shape('string','setup only: exact one-time rendezvous code.',{pattern:'^[0-9a-f]{32}$',minLength:32,maxLength:32}),
    }},
    output:{schema:{type:'object',required:['ok'],properties:{ok:{type:'boolean'},status:{type:'string'}}},render:(_args,v)=>[{type:'text',text:JSON.stringify(v)}]},
    async execute(args, exec) {
      if (!validArgs(args)) return fail('invalid-arguments');
      const a = {...args}, agent = exec?.agent, session = agent?.session, localSessionId = agent?.id;
      const setup = a.action === 'setup';
      const live = () => id(localSessionId) && agent.session === session && session?.id === localSessionId && session.header && !session.header.origin && !session.header.parentSession && !(session.header.delegationDepth > 0) && agents.get(localSessionId) === agent && !exec.signal.aborted && !lifetime?.aborted
        && (!setup || session.header.id === localSessionId && typeof session.header.cwd === 'string' && !!session.header.cwd && session.header.origin === undefined && session.header.parentSession === undefined && (session.header.delegationDepth ?? 0) === 0);
      const callId = exec?.rootCallId ?? exec?.callId;
      if (!callId || !exec?.signal || exec.environment !== undefined || !live()) return fail('unavailable');
      if (busy.has(session)) return fail('busy');
      busy.add(session);
      try {
        const proof = await turnProof(agents,session,exec.callId,setup);
        if (!proof || !live()) return fail('not-direct-owner-input');
        const check = async () => {
          if (!live()) return false;
          const now = await turnProof(agents,session,exec.callId,setup);
          return live() && !!now && !now.priorMutation && now.open === proof.open && now.rpcId === proof.rpcId && now.prompt === proof.prompt && now.requestId === proof.requestId;
        };
        if (proof.requestId && (a.action !== 'reply' || a.requestId !== proof.requestId)) return fail('remote-reply-only');
        const spendKey = `${proof.open}/${proof.rpcId ?? proof.requestId}`;
        if (a.action !== 'status' && (proof.priorMutation || spent.get(session) === spendKey)) return fail('already-requested');
        if (setup) {
          if (!setupInstruction(proof.prompt,a)) return fail('not-direct-owner-input');
          if (proof.asked) return fail('already-requested');
          if (typeof mail.setup !== 'function') return fail('mail_unavailable');
          if (a.role === 'windows' && approval.overrideOf?.(session) === 'never') return fail('approval-unavailable');
          if (!await check()) return fail('stale-turn');
          spent.set(session,spendKey); // one attempt; reject retries even on error, cancellation or HMR
          const signal = lifetime ? AbortSignal.any([exec.signal,lifetime]) : exec.signal;
          return await runSetup({mail,agent,session,approval,signal,callId,localSessionId,role:a.role,code:a.code,check});
        }
        let tuple;
        if (a.action === 'reply') {
          if (!proof.requestId && !(proof.prompt.endsWith(a.text) && phrase(proof.prompt.slice(0,-a.text.length).trimEnd(),`(?:回复\\s*|reply (?:to )?)${escape(a.requestId)}[：:]`))) return fail('not-direct-owner-input');
          tuple = {localSessionId,requestId:a.requestId,text:a.text};
        } else {
          const devices = cleanDevices(await mail.devices());
          const names = deviceId => {
            const row = devices.find(d=>d.deviceId===deviceId);
            return row ? [row.deviceId,...(row.name && devices.filter(d=>d.name===row.name || d.deviceId===row.name).length===1 ? [row.name]:[])] : [];
          };
          if (a.peerDeviceId && !names(a.peerDeviceId).length) return fail('mail_unpaired');
          // Refresh only paired mail metadata. Broad scans are bounded; a user
          // with many peers can give an exact device ID instead.
          const refresh = async peers => {
            if (peers.length > 16 || !mail.refresh) return false;
            const rows = await Promise.allSettled(peers.map(p=>mail.refresh(p)));
            return rows.every(r=>r.status==='fulfilled' && r.value?.ok === true);
          };
          const selectedPeers = a.peerDeviceId ? [a.peerDeviceId] : devices.map(d=>d.deviceId);
          if (a.action === 'status') {
            // Showing our own address never needs a network request. Only
            // explicitly checking invitations/status authorizes a fresh poll.
            const wantsRefresh = phrase(proof.prompt, '(?:查看|检查|刷新)(?:本会话的)?(?:会话邀请|会话连接|连接邀请|会话连接状态)|check (?:session invitations|mail status)');
            const refreshed = wantsRefresh && await refresh(selectedPeers);
            const state = await mail.status({localSessionId,...(a.peerDeviceId && {peerDeviceId:a.peerDeviceId})});
            const identity = await mail.identity();
            if (state?.ok !== true || !id(identity?.deviceId)) return fail('mail_unavailable');
            const links = cleanLinks(state.links), requests = cleanRequests(state.requests ?? []);
            return {ok:true,status:'address',deviceId:identity.deviceId,localSessionId,address:`${identity.deviceId}/${localSessionId}`,devices:devices.slice(0,64),links:links.slice(0,64),requests:requests.slice(-32),truncated:devices.length>64 || links.length>64 || requests.length>32,refreshed};
          }
          if (a.action === 'offer') {
            if (!names(a.peerDeviceId).some(n=>instruction('offer',proof.prompt,n,a.remoteSessionId,false))) return fail('not-direct-owner-input');
            tuple = {localSessionId,peerDeviceId:a.peerDeviceId,remoteSessionId:a.remoteSessionId};
          } else {
            if (a.action === 'accept') {
              if (proof.asked) return fail('already-requested');
              if (approval.overrideOf?.(session) === 'never') return fail('approval-unavailable');
              // Even a rejected/irrelevant phrase must not provoke an outbound
              // peer poll. Authorization to grant is rechecked on the actual
              // invitation below, after receiving candidate metadata.
              const willing = devices.map(d=>d.deviceId).filter(p=>names(p).some(n=>instruction('accept',proof.prompt,n,a.remoteSessionId,true)));
              if (!willing.length || (a.peerDeviceId && !willing.includes(a.peerDeviceId))) return fail('not-direct-owner-input');
              await refresh(willing);
            }
            // Deliberately unfiltered: an Agent-supplied device filter must not
            // turn several invitations/links into a fictitious "only one".
            const state = await mail.status({localSessionId});
            if (state?.ok !== true) return fail('mail_unavailable');
            const eligible = cleanLinks(state.links).filter(x => a.action==='accept' ? x.state==='invited' : a.action==='send' ? x.state==='linked' : x.state!=='closed');
            const matches = eligible.filter(x => names(x.peerDeviceId).some(n=>instruction(a.action,proof.prompt,n,x.remoteSessionId,eligible.length===1,a.text)));
            if (!matches.length) return fail(!eligible.length ? (a.action==='accept' ? 'mail_no_invitation':'mail_not_linked'):'not-direct-owner-input');
            if (matches.length !== 1) return fail('ambiguous-target');
            const {peerDeviceId,remoteSessionId} = matches[0];
            if (a.peerDeviceId && a.peerDeviceId!==peerDeviceId || a.remoteSessionId && a.remoteSessionId!==remoteSessionId) return fail('target-mismatch');
            tuple = {localSessionId,peerDeviceId,remoteSessionId};
            if (a.action === 'send') tuple.text = a.text;
            if (a.action === 'accept') {
              const plan = await mail.prepareAccept(tuple);
              const offerId = plan?.offerId, expiresAt = plan?.expiresAt;
              if (plan?.ok !== true || !id(offerId) || !Number.isSafeInteger(expiresAt) || expiresAt<=Date.now()) return fail('mail_no_invitation');
              if (!await check() || approval.overrideOf?.(session) === 'never') return fail('approval-unavailable');
              const displayReason = {
                zh:`允许本机会话 ${localSessionId} 与已配对设备 ${peerDeviceId} 的会话 ${remoteSessionId} 建立持续双向文本联系？对方可收到你的 Agent 按你指定目标自行组织的问题和定向答复，直到任一方关闭；不会自动共享会话记录、文件或设置。`,
                en:`Allow ongoing two-way text between this session ${localSessionId} and session ${remoteSessionId} on paired device ${peerDeviceId}? Each peer can receive agent-written questions on its owner's behalf and directed replies until either side closes the link. This does not automatically share session history, files or settings.`,
              };
              const signal = lifetime ? AbortSignal.any([exec.signal,lifetime]) : exec.signal;
              spent.set(session,spendKey);
              const answer = await approval.request({agent,callId,toolName:TOOL,reason:displayReason.en,displayReason,signal});
              if (answer !== 'allowed-once') return fail(answer==='rejected' || answer==='cancelled' ? answer : 'approval-unavailable');
              if (signal.aborted || expiresAt<=Date.now() || approval.overrideOf?.(session) === 'never') return fail('approval-unavailable');
              tuple = {...tuple,offerId};
            }
          }
        }
        if (!await check()) return fail('stale-turn');
        spent.set(session,spendKey);
        const result = await mail[a.action](tuple);
        if (result?.ok !== true) return fail(ERROR_CODES.has(result?.code) ? result.code : 'mail_unavailable');
        const status = {offer:'offered',accept:result.state==='linked'?'linked':'confirming',send:'queued',reply:'queued',close:'closed'}[a.action];
        return {ok:true,status,localSessionId,...(tuple.peerDeviceId && {peerDeviceId:tuple.peerDeviceId,remoteSessionId:tuple.remoteSessionId}),...(id(result.requestId) && {requestId:result.requestId}),...(a.action==='offer' && Number.isSafeInteger(result.expiresAt) && {expiresAt:result.expiresAt})};
      } catch (e) { return fail(ERROR_CODES.has(e?.code) ? e.code : 'mail_unavailable'); }
      finally { busy.delete(session); }
    },
  };
}
