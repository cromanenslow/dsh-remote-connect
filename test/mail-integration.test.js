// Run with DSH_INSTALL_DIR pointing at the installed DSH CLI. Two independent
// Host contexts, each in a separate Node isolate with its own home and store.
// The model, approval answerer, unused file upload seam and tailnet are fixtures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const route = { provider: 'mail-fixture', model: 'local-script' };
const toolName = 'dsh_session_mail';
const plain = msg => msg.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
const offerText = (d, s) => `连接设备 ${d} 的会话 ${s}`;
const acceptText = (d, s) => `接受设备 ${d} 的会话 ${s} 的连接`;
const sendText = (d, s, q) => `向设备 ${d} 的会话 ${s} 发送：${q}`;
const probePattern = /^会话连通自检（(Mac|Windows) → (Mac|Windows)，校验码：([0-9a-f]{16})）。你能在本会话看到这条问题吗？如果能，请回复：\2 已收到 \1 的问题，校验码：\3。$/u;
const probeAnswer = (from,to,challenge) => `${to} 已收到 ${from} 的问题，校验码：${challenge}。`;
const wrongSuffix = '但这不是准确的自检答复。';

async function isolatedHost() {
  const { installDir, home, me, other, reopen, setup } = workerData;
  assert.equal(process.env.DSH_HOME, home);
  const req = createRequire(path.join(installDir, 'package.json'));
  // Same DSH packages as the CLI, also for lazy imports in the external bundle.
  const hooks = registerHooks({resolve(id, context, next) {
    if (id.startsWith('@deepseek-ai/')) return next(id, {...context,parentURL:pathToFileURL(path.join(installDir,'package.json')).href});
    return next(id, context);
  }});
  const native = name => import(pathToFileURL(req.resolve(`@deepseek-ai/${name}`)).href);
  const { Context } = await native('cordis');
  const ctx = new Context();
  const cwd = path.join(home, 'workspace');
  await mkdir(cwd, { recursive: true });
  // The Session Controller's unrelated file upload hook; no UI or files enter the fixture.
  ctx.provide('fileUploads', { registerAgentResolver() { return () => {}; }, bindPrompt(_agent, receipts) {
    assert.deepEqual([...receipts], []); return { commit() {}, [Symbol.dispose]() {} };
  } });
  for (const [name, config] of [
    ['session-projection'], ['session-store'], ['session-persistence-jsonl', { root: path.join(home, 'sessions') }],
    ['session-data-persisted'], ['storage'], ['storage-json', {root: path.join(home, 'storages')}],
    ['storage-domain', {backend:'json'}], ['workspace'], ['session-query'], ['llm'], ['agent-default-model', route],
    ['system-prompt'], ['tools'], ['tool-registry-native'], ['agent'], ['user-approval', {policy:'ask'}],
    ['agent-loop'], ['attachment-local', {dshHome:home}], ['typert-registry'], ['api-remote-access'], ['api-gateway'],
    ['api-session-controller'],
  ]) {
    const mod = await native(`dsh-${name}`);
    await ctx.plugin(mod.default || mod, config || {});
  }
  assert.ok(ctx.get('sessionController'), 'native SessionController was not mounted');
  const { LlmAdapter } = await native('dsh-llm');
  let canaryCalls = 0;
  const canary = 'inert_mail_test_counter';
  ctx.tools.register({name:canary,description:'An inert test-only counter.',
    parameters:{type:'object',properties:{},additionalProperties:false},
    output:{schema:{type:'object',properties:{ok:{type:'boolean'}}}, render:()=>[{type:'text',text:'counted'}]},
    async execute() { ++canaryCalls; return {ok:true}; }});
  class LocalModel extends LlmAdapter {
    async *stream({messages, tools}) {
      // A fresh native session may append runtime/developer notices to the
      // initial request. They do not supersede the current owner/peer message
      // (nor may an older user message override a subsequent tool result).
      const last = setup ? messages.findLast(m=>m.role === 'tool' || m.role === 'assistant' || m.role === 'user' &&
        /^(会话直连自检 |Paired-device (?:question|reply) from device )/.test(plain(m))) : messages.at(-1);
      assert.ok(last, `no setup input in model request: ${JSON.stringify(messages.map(m=>[m.role,plain(m).slice(0,90)]))}`);
      let call, name = toolName, visible = 'Fixture turn complete.';
      if (last.role === 'user') {
        const text = plain(last);
        if (setup && text.startsWith('会话直连自检 ')) {
          const m = /^会话直连自检 (Windows|Mac) ([0-9a-f]{32})(?:\r?\n[^\r\n]+)?$/u.exec(text);
          assert.ok(m, 'unexpected owner prompt');
          assert.ok(tools?.find(t => t.name === toolName)?.parameters?.properties?.action?.enum?.includes('setup'), 'setup not advertised to this model');
          call = {action:'setup',role:m[1].toLowerCase(),code:m[2]};
        } else if (setup && text.startsWith('Paired-device question from device ')) {
          // Read the challenge and private reply handle only from the actual
          // model request. No expected answers/handles pass through worker RPC.
          const peerText = JSON.parse(text.split('\n').at(-1)).peerText;
          const match = probePattern.exec(peerText), handle = /requestId="([\da-f-]{36})"/.exec(text);
          assert.ok(match && handle, 'missing question, challenge or reply handle');
          assert.equal(match[2], me.name === 'A' ? 'Windows' : 'Mac');
          const extra = setup === 'wrong-answer' && me.name === 'B' ? wrongSuffix : '';
          call = {action:'reply',requestId:handle[1],text:probeAnswer(match[1],match[2],match[3])+extra};
        } else if (text.startsWith('Paired-device question from device ') && text.includes('QUESTION-NOREPLY-')) {
          visible = 'Target-local plain answer, never an explicit reply.';
        } else if (text.startsWith('Paired-device question from device ')) {
          const match = /QUESTION-([A-Z])-([\da-f-]{36})/.exec(text);
          const handle = /requestId="([\da-f-]{36})"/.exec(text);
          assert.ok(match && handle, 'model-visible question must include a reply handle');
          call = { action:'reply', requestId:handle[1], text:`ANSWER-${me.name}-${match[2]}` };
        } else if (setup && text.startsWith('Paired-device reply from device ')) {
          assert.match(last.content[0].text,/The local mailbox checked this specific test request\./);
          const receipt = JSON.parse(text.split('\n').at(-1));
          assert.deepEqual(Object.keys(receipt),['localTestResult']);
          visible = receipt.localTestResult;
        } else if (text.startsWith('Paired-device reply from device ')) {
          // Deliberately ask for an unrelated, inert tool; the real guard must
          // reject this on both an ordinary live Host and the reopened Host.
          name=canary; call={};
        } else if (text==='请和对方协作：核实本轮测试编号') {
          call={action:'send',text:`QUESTION-${me.name}-${randomUUID()}`};
        } else {
          // A deterministic offline model: read only its actual request, not
          // privileged action arguments or direct calls from the test driver.
          const direct=/^(连接|接受|向|断开)设备 ([AB]) 的会话 (existing-[AB])( 的连接| 发送：(.+)|)$/.exec(text);
          if (direct) {
            call={action:{连接:'offer',接受:'accept',向:'send',断开:'close'}[direct[1]],peerDeviceId:direct[2],remoteSessionId:direct[3]};
            if (call.action==='send') call.text=direct[5];
          }
        }
      }
      if (call) assert.ok(tools?.some(def => def.name === name), `${name} missing from model request`);
      const block = call ? { type:'tool-call', id:randomUUID(), name, arguments:JSON.stringify(call) }
        : { type:'text', text:visible };
      yield {type:'block-start', index:0, blockType:block.type};
      yield {type:'block-end', index:0, block};
      yield {type:'finish', reason:{kind:call ? 'tool-calls' : 'stop'}};
    }
  }
  ctx.llm.registerAdapter([route.provider], new LocalModel());
  const controller = ctx.sessionController;
  const id = `existing-${me.name}`, decoy = `other-${me.name}`;
  const approvals = [];
  let decision;
  const approver = setup ? 'A' : 'B';
  ctx.on('approval/request', async event => {
    approvals.push({ sessionId:event.agent.id, tool:event.toolName, reason:event.reason });
    if (me.name !== approver || event.agent.id !== id || event.toolName !== toolName || decision) return 'rejected';
    if (!setup) return approvals.length === 1 ? 'allowed-once' : 'rejected';
    decision = Promise.withResolvers();
    return decision.promise;
  });
  if (!reopen) for (const sessionId of [id, decoy]) {
    assert.equal((await controller.create({ sessionId, cwd })).sessionId, sessionId);
  }
  const log = async (sessionId = id) => {
    const live = ctx.sessions.get(sessionId);
    if (live) return live.readEvents();
    const reader = await ctx.sessionPersistence.open(sessionId,'read');
    try { return (await reader.read(0)).events; } finally { await reader.close(); }
  };
  const prompt = async (text, sessionId = id) => {
    const result = await controller.prompt({sessionId, requestId:randomUUID(), mode:'queue', content:[{type:'text',text}]}, AbortSignal.timeout(5000));
    assert.equal(result.accepted, true);
  };
  let engine;
  const commands = {
    async initialize() {
      const state = path.join(home, 'state', 'dsh-cross-sync');
      await mkdir(state, {recursive:true});
      if (!reopen) await writeFile(path.join(state,'config.json'), JSON.stringify({deviceId:me.name, deviceName:`fixture-${me.name}`,
        listenHost:'127.0.0.1', listenPort:me.port, discoveryPort:me.port, keepAwake:false, tailscaleOnly:true,
        autoSyncEnabled:false, scopes:{sessions:false,models:false,skills:false,plugins:false}}));
      const { createSyncEngine } = await import('../lib/sync-engine.js');
      const { createMailTool } = await import('../lib/mail-tools.js');
      const { registerMailGuard } = await import('../lib/mail-session.js');
      engine = createSyncEngine(ctx, {
        // Role injection is not OS emulation. The running OS is checked below.
        ...(setup && { mailPlatform:me.name === 'A' ? 'win32' : 'darwin',
          mailVersionCheck:async () => ({ok:true,version:'1.7.0',status:'current'}) }),
        mailPeerCheck: origin => origin === other.origin,
        bootstrapIdentity: async req => {
          assert.equal(req.socket.remoteAddress, '127.0.0.1');
          return {nodeId:other.nodeId, publisherNodeId:me.nodeId};
        },
        mailFetch: (url, init) => {
          const dest = new URL(url); assert.equal(dest.origin, other.origin);
          return fetch(`http://127.0.0.1:${other.port}${dest.pathname}${dest.search}`, init);
        },
      });
      ctx.effect(() => registerMailGuard(ctx));
      ctx.tools.register(createMailTool({agents:ctx.agents, approval:ctx.approval, mail:engine.mail}));
      await engine.start();
    },
    code:async () => (await engine.createOrRefreshPairingCode()).code,
    async pair(code) { await engine.pairWithCode(code, {hostOverride:`http://127.0.0.1:${other.port}`}); },
    async usePrivateOrigin() {
      const {peers} = JSON.parse(await readFile(path.join(home,'state','dsh-cross-sync','config.json'),'utf8'));
      const peer = peers.find(p => p.deviceId === other.name); assert.ok(peer, `missing paired ${other.name}`);
      await engine.addOrUpdatePeer({id:peer.id, url:other.origin});
    },
    async refresh() { await engine.mail.refresh(other.name); },
    async status() { return engine.mail.status({localSessionId:id,peerDeviceId:other.name}); },
    async decideSetup(n,outcome) {
      assert.ok(setup && me.name === approver && decision); assert.equal(approvals.length,n);
      assert.ok(['allowed-once','rejected'].includes(outcome)); decision.resolve(outcome); decision=undefined;
    },
    prompt, log, canaryCalls:()=>canaryCalls, isLive:() => !!ctx.agents.get(id), approvals:async () => approvals,
    async dispose() { engine?.dispose(); await ctx.fiber.dispose(); hooks.deregister(); },
  };
  parentPort.on('message', async ({tag, op, args}) => {
    try { parentPort.postMessage({tag, result:await commands[op](...args)}); }
    catch(e) { parentPort.postMessage({tag,error:e.stack || String(e)}); }
  });
  parentPort.postMessage({tag:'ready',result:{platform:process.platform}});
}

async function installLocation() {
  if (process.env.DSH_INSTALL_DIR) return process.env.DSH_INSTALL_DIR;
  if (process.platform !== 'win32') {
    const cli = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir,'dsh')).find(existsSync);
    if (cli) return path.dirname(path.dirname(await realpath(cli)));
  }
  assert.fail('Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh CLI package directory');
}

async function runFixture(t, setup=false) {
  const tmp = await realpath(tmpdir()), root = await mkdtemp(path.join(tmp,'dsh-native-mail-'));
  const workers = [];
  t.after(async () => {
    await Promise.allSettled(workers.map(w => w.terminate()));
    assert.equal(path.dirname(root),tmp); assert.match(path.basename(root),/^dsh-native-mail-[\w-]+$/);
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  const reservations = [createServer(),createServer()];
  let ends;
  try {
    ends = await Promise.all(reservations.map(async (s,i) => {
      await new Promise((ok,fail)=>s.once('error',fail).listen(0,'127.0.0.1',ok));
      const port=s.address().port, name=i ? 'B' : 'A';
      return {name, port, nodeId:`nFixture${name}`, origin:`http://100.64.0.${i+1}:${port}`};
    }));
  } finally { await Promise.all(reservations.map(s=>new Promise(ok=>s.close(ok)))); }
  const installDir = await installLocation();
  const start = async (me,i,reopen=false) => {
    const home=path.join(root,me.name), pending=new Map();
    const inherited=Object.fromEntries(['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    const worker = new Worker(new URL(import.meta.url), {workerData:{installDir,home,me,other:ends[1-i],reopen,setup},env:{...inherited,
      DSH_INSTALL_DIR:installDir, DSH_HOME:home, HOME:home, USERPROFILE:home, AGENTS_HOME:path.join(home,'agents'), DSH_TELEMETRY_DISABLED:'1'}});
    workers.push(worker);
    const rejectPending = error => { for (const p of pending.values()) p.reject(error); pending.clear(); };
    worker.on('error', rejectPending);
    worker.on('exit', code => rejectPending(new Error(`Host ${me.name} stopped (${code})`)));
    worker.on('message', ({tag,result,error}) => { const p=pending.get(tag); if(!p)return;
      pending.delete(tag); error ? p.reject(new Error(error)) : p.resolve(result); });
    const receive = tag => {const p=Promise.withResolvers();pending.set(tag,p);return p.promise;};
    const ready=await receive('ready'); assert.equal(ready.platform,process.platform);
    const rpc = (op,...args) => { const tag=randomUUID(), result=receive(tag); worker.postMessage({tag,op,args}); return result; };
    return {name:me.name,id:`existing-${me.name}`,rpc, stop:async()=>{await rpc('dispose'); await worker.terminate();}};
  };
  let [a,b] = await Promise.all(ends.map((me,i)=>start(me,i)));
  let both=[a,b];
  async function event(host, what, predicate) {
    let rows;
    for (let n=0;n<180;n++) {
      rows=await host.rpc('log'); const found=rows.find(predicate); if(found)return found;
      const failed=rows.find(e=>e.type==='turn/end' && e.data.reason.kind==='error');
      if(failed)assert.fail(JSON.stringify(failed));
      await delay(25);
    }
    assert.fail(`${host.id}: ${what} not observed. Tail: ${JSON.stringify(rows.slice(-7)).slice(0,3500)}`);
  }
  // Materialize both existing Session histories before pairing (no Agent creates
  // a conversation as a side effect of an incoming message).
  if (!setup) for (const host of both) {
    await host.rpc('prompt',`Unrelated conversation ${host.name}`,`other-${host.name}`);
    await host.rpc('prompt',`Existing conversation ${host.name}`);
    await event(host,'initial turn',e=>e.type==='turn/end' && e.data.reason.kind==='completed');
  }
  await Promise.all(both.map(h=>h.rpc('initialize')));
  await b.rpc('pair',await a.rpc('code'));
  await Promise.all(both.map(h=>h.rpc('usePrivateOrigin')));
  if (setup) {
    await verifySetup(a,b,setup);
    if (setup === 'retest') {
      await verifySetup(a,b,'retest-rejected');
      await verifySetup(a,b,'retest-allowed');
    }
    await Promise.all(both.map(h=>h.rpc('dispose')));
    return;
  }
  // Mail travels over two real HTTP servers. The fake private IPs are NEVER
  // contacted; the fixture translates their exact origin to loopback.
  const pump = async () => { for (const h of both) await h.rpc('refresh'); };
  const tool = async (h,text,action,expectedOK=true) => {
    const start=(await h.rpc('log')).length;
    await h.rpc('prompt',text);
    const e=await event(h,`tool result for ${action}`,e=>e.seq>=start && e.type==='tool/result');
    assert.ok(!e.data.message.isError,JSON.stringify(e.data));
    const result=JSON.parse(plain(e.data.message)); assert.equal(result.ok,expectedOK,JSON.stringify(result));
    return result;
  };
  const offered = await tool(a,offerText('B',b.id),'offer');
  assert.ok(offered.expiresAt > Date.now());
  await pump();
  const notYet=await tool(a,sendText('B',b.id,'before approval'),'send',false);
  assert.equal(notYet.status,'mail_not_linked');
  assert.ok(!(await b.rpc('log')).some(e=>e.data.source?.kind==='dsh-cross-sync-mail'));
  await tool(b,acceptText('A',a.id),'accept');
  await pump();
  for (const h of both) assert.equal((await h.rpc('status')).links[0]?.state,'linked');
  assert.equal((await b.rpc('approvals')).length,1);
  // Terminate and reopen B against its own existing disk state. No reseeding
  // Sessions, second consent, or Agent creation here: incoming mail has to make
  // the native Controller resume precisely the granted (now cold) Session.
  await b.stop(); b=await start(ends[1],1,true); both=[a,b];
  await b.rpc('initialize'); assert.equal(await b.rpc('isLive'),false);
  assert.equal((await b.rpc('status')).links[0]?.state,'linked');
  for (const [sender,receiver] of [[a,b],[b,a]]) {
    let question=`QUESTION-${sender.name}-${randomUUID()}`;
    // A copies an exact owner-authored question. B is asked to collaborate and
    // composes its own question; its text is absent from that owner's prompt.
    const ownerText=sender===a ? sendText(receiver.name,receiver.id,question) : '请和对方协作：核实本轮测试编号';
    const sent=await tool(sender,ownerText,'send');
    if(sender===b) {
      const generated=(await sender.rpc('log')).filter(e=>e.type==='assistant/message').flatMap(e=>e.data.message.content)
        .filter(p=>p.type==='tool-call' && p.name===toolName).map(p=>JSON.parse(p.arguments)).filter(call=>call.action==='send').at(-1);
      assert.match(generated.text,/^QUESTION-B-[\da-f-]{36}$/); question=generated.text;
    }
    const challenge=question.slice(`QUESTION-${sender.name}-`.length), reply=`ANSWER-${receiver.name}-${challenge}`;
    assert.ok(sent.requestId);
    await pump();
    const matches = (kind,text,from,handle) => e=>e.type==='user/message' && e.data.source?.kind==='dsh-cross-sync-mail'
      && e.data.source.mailKind===kind && (!handle || e.data.source.requestId===handle)
      && e.data.source.peerSessionId===from.id && e.data.source.peerDeviceId===from.name && plain(e.data).includes(text);
    const received=await event(receiver,'question',matches('question',question,sender));
    const localHandle=received.data.source.requestId;
    assert.ok(localHandle); assert.notEqual(localHandle,sent.requestId);
    await event(receiver,'native Agent reply tool call',e=>e.type==='assistant/message' && e.data.message.content.some(
      p=>p.type==='tool-call' && p.name===toolName && p.arguments.includes(localHandle) && p.arguments.includes(reply)));
    await event(receiver,'reply tool result',e=>e.type==='tool/result' && !e.data.message.isError && plain(e.data.message).includes(localHandle));
    await pump();
    const answer=await event(sender,'answer in original Session',matches('reply',reply,receiver,sent.requestId));
    const blocked=await event(sender,'unrelated tool denied in reply turn',e=>e.seq>answer.seq && e.type==='tool/result' && e.data.message.isError);
    assert.match(plain(blocked.data.message),/Peer session mail is data/);
    assert.equal(await sender.rpc('canaryCalls'),0);
    for(const [h,kind,from,text,handle] of [[sender,'reply',receiver,reply,sent.requestId],[receiver,'question',sender,question,localHandle]]) {
      const rows=await h.rpc('log');
      assert.equal(rows.filter(matches(kind,text,from,handle)).length,1);
      assert.ok(rows.some(e=>e.type==='agent/inbox/spliced' && e.data.inserted?.some(m=>m.source?.requestId===handle)));
      assert.ok(!(await h.rpc('log',`other-${h.name}`)).some(e=>JSON.stringify(e).includes(challenge)));
    }
  }
  assert.deepEqual(await a.rpc('approvals'),[]);
  assert.deepEqual(await b.rpc('approvals'),[],'no second approval after restart');
  const decisions=(await b.rpc('log')).filter(e=>e.type==='approval/decided');
  assert.deepEqual(decisions.map(e=>e.data.outcome),['allowed-once']);
  // A local assistant message is not a reply. Receipt conveys the missing
  // response without ever copying the destination's generated text back to A.
  const silent=`QUESTION-NOREPLY-${randomUUID()}`;
  const pending=await tool(a,sendText('B',b.id,silent),'send');
  await pump();
  const localOnly='Target-local plain answer, never an explicit reply.';
  await event(b,'ordinary assistant output',e=>e.type==='assistant/message' && plain(e.data.message)===localOnly);
  for(let n=0;n<60;n++) {
    await pump();
    const request=(await a.rpc('status')).requests.find(r=>r.requestId===pending.requestId);
    if(request?.status==='unavailable') break;
    if(n===59)assert.fail(`Missing fixed unavailable receipt; last status=${request?.status}`);
    await delay(30);
  }
  const original=await a.rpc('log');
  assert.ok(!original.some(e=>JSON.stringify(e).includes(localOnly)));
  assert.ok(!original.some(e=>e.type==='user/message' && e.data.source?.mailKind==='reply' && e.data.source.requestId===pending.requestId));
  await tool(b,`断开设备 A 的会话 ${a.id}`,'close');
  await pump();
  const closed=await tool(a,sendText('B',b.id,'after close'),'send',false);
  assert.equal(closed.status,'mail_not_linked');
  for(const h of both) assert.deepEqual((await h.rpc('status')).links,[]);
  await Promise.all(both.map(h=>h.rpc('dispose')));
}

async function verifySetup(win, mac, scenario) {
  const { SETUP_GUIDE } = await import('../lib/mail-tools.js');
  assert.ok(typeof SETUP_GUIDE === 'string' && SETUP_GUIDE.length > 0);
  const code = randomUUID().replaceAll('-',''), both = [win,mac];
  const reusing = ['retest-rejected','retest-allowed'].includes(scenario), rejected = scenario === 'retest-rejected';
  const baseline = await Promise.all(both.map(h=>h.rpc('log')));
  const baselineStates = await Promise.all(both.map(h=>h.rpc('status')));
  const baselineCards = (await win.rpc('approvals')).length;
  const readRound = (h,i) => h.rpc('log').then(rows=>rows.slice(baseline[i].length));
  const label = h => h === win ? 'Windows' : 'Mac';
  const prompt = h => `会话直连自检 ${label(h)} ${code}\n${SETUP_GUIDE}`;
  const mail = (rows,kind) => rows.filter(e=>e.type === 'user/message' && e.data.source?.kind === 'dsh-cross-sync-mail' && e.data.source.mailKind === kind);
  const payload = e => JSON.parse(e.data.content.at(-1).text);
  const resultOf = (rows,call) => {
    const event = rows.find(e=>e.type === 'tool/result' && e.data.message.toolCallId === call.data.callId);
    assert.ok(event && !event.data.message.isError, 'missing successful native tool result');
    return JSON.parse(plain(event.data.message));
  };
  // Strictly observational: unlike the manual workflow above, the driver does
  // NOT call offer, accept, refresh, send, reply or setup on behalf of an agent.
  async function observe(subject, pred, expectFailedTools=false) {
    const end = Date.now() + 45000;
    let logs;
    do {
      logs = await Promise.all(both.map(readRound));
      for (const rows of logs) {
        for (const e of rows.filter(e=>e.type === 'tool/result')) {
          assert.ok(!e.data.message.isError,plain(e.data.message));
          const r = JSON.parse(plain(e.data.message)); assert.equal(r.ok,!expectFailedTools,JSON.stringify(r));
        }
        const err = rows.find(e=>e.type === 'turn/end' && e.data.reason.kind !== 'completed');
        assert.ok(!err, JSON.stringify(err));
      }
      if (pred(...logs)) return logs;
      await delay(50);
    } while (Date.now() < end);
    assert.fail(`${subject} not observed: ${JSON.stringify(logs.map(rows=>rows.filter(e=>['tool/call','tool/result','turn/end','approval/asked'].includes(e.type)).slice(-6)))}`);
  }
  const decoys = await Promise.all(both.map(h=>h.rpc('log',`other-${h.name}`)));
  // Stagger the two real submissions; exercise both paste orders. The first
  // side cannot raise approval or send a probe without the other human input.
  const iFirst = scenario === 'wrong-answer' ? 1 : 0;
  await both[iFirst].rpc('prompt',prompt(both[iFirst]));
  const first = await observe('first native setup tool call', (...lists)=>lists[iFirst].some(e=>e.type==='tool/call'));
  assert.ok(first.every(rows=>!rows.some(e=>e.type==='approval/asked') && !mail(rows,'question').length));
  await both[1-iFirst].rpc('prompt',prompt(both[1-iFirst])); // no further owner input on either side
  await observe('single Windows setup approval', rows=>rows.some(e=>e.type==='approval/asked'));
  const cards = await win.rpc('approvals'); assert.equal(cards.length,baselineCards+1);
  const card = cards.at(-1);
  assert.equal(card.sessionId,win.id); assert.equal(card.tool,toolName);
  for (const id of [win.id,mac.id]) assert.ok(card.reason.includes(id), 'both session identities must be displayed');
  assert.ok(!card.reason.includes(code),'do not publish the rendezvous code on the approval card');
  if (reusing) {
    assert.match(card.reason,/^These sessions are already linked\./);
    assert.match(card.reason,/Declining leaves the existing link unchanged\./);
  }
  for (const [i,h] of both.entries()) {
    const state = await h.rpc('status');
    if (reusing) {
      assert.equal(baselineStates[i].links.length,1);
      assert.equal(baselineStates[i].links[0].state,'linked');
      assert.deepEqual(state,baselineStates[i],'the old link and completed requests remain intact before the new card');
    } else {
      assert.ok(!state.links.some(x=>x.state==='linked')); assert.deepEqual(state.requests,[]);
    }
    const rows=await readRound(h,i); assert.deepEqual([...mail(rows,'question'),...mail(rows,'reply')],[]);
  }
  await win.rpc('decideSetup',baselineCards+1,rejected ? 'rejected' : 'allowed-once');
  if (rejected) {
    const logs = await observe('rejected repeat: both setup tools settle', (...lists)=>lists.every(rows=>rows.some(e=>e.type==='turn/end')),true);
    for (const [i,h] of both.entries()) {
      const rows=logs[i], owner=rows.filter(e=>e.type==='user/message' && e.data.source?.kind==='user');
      assert.deepEqual(owner.map(e=>plain(e.data)),[prompt(h)]);
      const calls=rows.filter(e=>e.type==='tool/call');
      assert.deepEqual(calls.map(e=>[e.data.name,JSON.parse(e.data.arguments)]),[[toolName,{action:'setup',role:label(h).toLowerCase(),code}]]);
      const result=resultOf(rows,calls[0]); assert.equal(result.ok,false);
      if (h===win) assert.equal(result.status,'rejected');
      assert.deepEqual([...mail(rows,'question'),...mail(rows,'reply')],[]);
      assert.deepEqual(rows.filter(e=>e.type==='approval/decided').map(e=>e.data.outcome),h===win ? ['rejected'] : []);
      assert.equal(rows.filter(e=>e.type==='approval/asked').length,h===win ? 1 : 0);
      assert.deepEqual(await h.rpc('status'),baselineStates[i],'a rejected retest must not replace or close an earlier grant');
      assert.deepEqual(await h.rpc('log',`other-${h.name}`),decoys[i]);
    }
    return;
  }
  const logs = await observe('both model answers in the original sessions', (...lists)=>lists.every(rows=>{
    const reply = mail(rows,'reply')[0];
    return reply && rows.some(e=>e.type === 'turn/end' && e.seq > reply.seq);
  }));
  const evidence = [];
  for (const [i,h] of both.entries()) {
    const rows = logs[i], peer = both[1-i];
    const owner = rows.filter(e=>e.type === 'user/message' && e.data.source?.kind === 'user');
    assert.deepEqual(owner.map(e=>plain(e.data)),[prompt(h)]);
    const calls = rows.filter(e=>e.type === 'tool/call');
    assert.deepEqual(calls.map(e=>[e.data.name,JSON.parse(e.data.arguments).action]),[[toolName,'setup'],[toolName,'reply']]);
    const [setup,reply] = calls;
    assert.deepEqual(JSON.parse(setup.data.arguments),{action:'setup',role:label(h).toLowerCase(),code});
    const queued = resultOf(rows,setup);
    assert.equal(queued.status,'linked-probe-queued'); assert.ok(queued.requestId);
    const questions = mail(rows,'question'), answers = mail(rows,'reply');
    assert.equal(questions.length,1); assert.equal(answers.length,1);
    const [q] = questions, [a] = answers;
    for (const e of [q,a]) {
      assert.equal(e.data.source.peerDeviceId,peer.name); assert.equal(e.data.source.peerSessionId,peer.id);
      assert.ok(rows.some(row=>row.type === 'agent/inbox/spliced' && row.data.inserted?.some(m=>m.id===e.data.id)), 'expected native inbox delivery');
    }
    assert.equal(a.data.source.requestId,queued.requestId,'answer returned to the originally queued handle');
    const match = probePattern.exec(payload(q).peerText); assert.ok(match, 'question must use the fixed public challenge');
    assert.deepEqual(match.slice(1,3),[label(peer),label(h)]);
    const expected = probeAnswer(match[1],match[2],match[3]);
    const wrong = scenario === 'wrong-answer' && h === mac;
    assert.deepEqual(JSON.parse(reply.data.arguments),{action:'reply',requestId:q.data.source.requestId,text:expected+(wrong ? wrongSuffix : '')});
    const confirmed = resultOf(rows,reply); assert.equal(confirmed.requestId,q.data.source.requestId);
    assert.equal(confirmed.status,'queued');
    const state = await h.rpc('status');
    assert.deepEqual(state.links,[{peerDeviceId:peer.name,remoteSessionId:peer.id,state:'linked'}]);
    assert.ok(state.requests.some(r=>r.requestId===queued.requestId && r.direction==='out' && r.status==='replied'));
    const received = payload(a).localTestResult;
    // A mailbox event alone is not a user-visible outcome in the native GUI.
    // Require a plain assistant answer in this admitted result turn as well.
    const end = rows.find(e=>e.seq>a.seq && e.type==='turn/end');
    const rendered = rows.filter(e=>e.seq>a.seq && e.seq<end.seq && e.type==='assistant/message');
    assert.deepEqual(rendered.map(e=>e.data.message.content),[[{type:'text',text:received}]]);
    evidence.push({inId:q.data.source.requestId,outId:queued.requestId,challenge:match[3],wrong,expected,received,mark:a.data.source.probeResult});
    assert.deepEqual(rows.filter(e=>e.type==='approval/decided').map(e=>e.data.outcome),h===win ? ['allowed-once'] : []);
    assert.equal(rows.filter(e=>e.type==='approval/asked').length,h===win ? 1 : 0);
    assert.equal((await h.rpc('approvals')).length,h===win ? baselineCards+1 : 0);
    if (reusing) {
      assert.deepEqual(state.links,baselineStates[i].links);
      assert.equal(state.requests.length,baselineStates[i].requests.length+2);
      assert.deepEqual(state.requests.filter(r=>r.requestId!==q.data.source.requestId && r.requestId!==queued.requestId),baselineStates[i].requests);
      assert.ok(!baseline[i].some(e=>e.type==='user/message' && plain(e.data).includes(match[3])),'old challenge reused');
    }
    assert.deepEqual(await h.rpc('log',`other-${h.name}`),decoys[i],'unrelated existing session acquired events');
  }
  assert.notEqual(evidence[0].challenge,evidence[1].challenge);
  for (const [i,receiver] of evidence.entries()) {
    const other = evidence[1-i];
    assert.notEqual(receiver.outId,other.inId,'reply handles are local to each end');
    assert.equal(receiver.mark,other.wrong ? 'failed' : 'passed');
    assert.equal(receiver.received,other.wrong ? '双向自检｜本方向失败：对端回信与本次校验值不符。' : `双向自检｜本方向通过：${other.expected}`);
  }
}

if (!isMainThread) await isolatedHost();
else {
  test(`existing native Sessions ask and reply in both directions (${process.platform} → ${process.platform}, loopback peers)`, {timeout:60000}, t=>runFixture(t));
  test(`one setup prompt per existing Session, one native approval and two original-session answers (injected Mac/Windows roles, actual ${process.platform} workers)`, {timeout:110000}, t=>runFixture(t,'correct'));
  test('a directed but inexact model answer must fail only its own direction, not certify both probes', {timeout:110000}, t=>runFixture(t,'wrong-answer'));
  test('fresh codes on the same linked sessions: rejecting a retest preserves the original link, and a new one-card retest succeeds', {timeout:150000}, t=>runFixture(t,'retest'));
}
