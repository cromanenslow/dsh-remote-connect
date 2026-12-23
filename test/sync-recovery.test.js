import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSyncEngine, sessionTransferTimeout } from '../lib/sync-engine.js';
import { statusFromCli } from '../lib/tailscale-helper.js';
import { createUpdateChannel } from '../lib/update-channel.js';
import { projectKey } from '../lib/paths.js';

const daemon = (BackendState, online = true) => statusFromCli({ BackendState,
  Self: { Online: online, TailscaleIPs: ['100.65.0.1'], DNSName: 'self.ts.net.' },
  Peer: { peer: { HostName: 'remote', Online: true, TailscaleIPs: ['100.65.0.2'] } } });
const peer = { id: 'remote', deviceId: 'remote', name: 'remote', enabled: true, url: 'http://100.65.0.2:38420' };
const lan = { ...peer, id: 'lan', deviceId: 'lan', url: 'http://127.0.0.1:38420' };
const scopes = { sessions: true, skills: false, models: false, plugins: false };

test('session transfers budget for the full payload on slower relays, never unbounded', () => {
  const MiB = 1024 * 1024;
  for (const n of [0, undefined, NaN, -1, 4 * MiB, 64 * MiB + 1, Infinity]) {
    assert.equal(sessionTransferTimeout(n), 120_000);
  }
  assert.ok(sessionTransferTimeout(24 * MiB) > 120_000);
  const bundled = 46.5 * MiB;
  assert.ok(sessionTransferTimeout(bundled) > bundled / (200 * 1024) * 1000);
  assert.equal(sessionTransferTimeout(64 * MiB), 300_000);
});

async function temp(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(path.join(parent, 'dsh-recovery-test-'));
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^dsh-recovery-test-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

async function fixture(t, { peers = [peer], auto = false, history = [], transfer } = {}) {
  const root = await temp(t), dir = path.join(root, 'state', 'dsh-cross-sync');
  await mkdir(dir, { recursive: true });
  const json = (file,value) => writeFile(path.join(dir, `${file}.json`), JSON.stringify(value));
  await json('config', { deviceId:'local', serverEnabled:false, keepAwake:false, autoSyncEnabled:auto, autoSyncIntervalMinutes:1, scopes, peers });
  await json('history', history);
  await json('secrets', { serverToken: 'fixture', peerTokens: Object.fromEntries(peers.map(p => [p.id, 'fixture'])) });
  const calls = [];
  const link = { status: daemon('Stopped',false), present:false };
  t.mock.method(globalThis, 'fetch', async (url,init) => {
    const u = new URL(url), route = u.pathname.slice('/sync/v1/'.length);
    const id = peers.find(p => p.url===u.origin)?.deviceId;
    calls.push([id,route]);
    if (route === 'hello') {
      if (link.fail) throw new TypeError('fetch failed');
      return Response.json({ok:true, protocol:1, deviceId:link.wrongIdentity ? 'another' : id, scopes});
    }
    if (route === 'manifest') return Response.json({ok:true, device:{id}, sessions:[]});
    return transfer(route,init);
  });
  const saved = { DSH_HOME:process.env.DSH_HOME, AGENTS_HOME:process.env.AGENTS_HOME };
  const ctx = Object.assign(new EventEmitter(), {get:()=>undefined});
  let engine;
  try {
    process.env.DSH_HOME=root;
    process.env.AGENTS_HOME=path.join(root,'agents');
    engine = createSyncEngine(ctx, { tunnelStatus:async()=>link.status, tunnelPresent:()=>link.present, changeDelayMs:10 });
  } finally {
    for (const [k,v] of Object.entries(saved)) v===undefined ? delete process.env[k] : process.env[k]=v;
  }
  t.after(() => engine.dispose());
  await engine.start();
  const state = () => engine.getState({trackModels:false});
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await wait(0);
    for (let i = 0; i < 100; i++) {
      const current = await state();
      if (!current.syncing.active) return current;
      await wait(5);
    }
    assert.fail('automatic round did not finish');
  };
  return {root, engine, calls, link, state, tick, ctx};
}

test('a stopped or login-pending CLI does not expose cached addresses or online peers', () => {
  for (const status of [daemon('Stopped'),daemon('NeedsLogin'),daemon('NeedsMachineAuth'),daemon('Starting'),daemon('Running',false)]) {
    assert.equal(status.connected,false);
    assert.equal(status.selfIp,null);
    assert.equal(status.selfDnsName,null);
    assert.deepEqual(status.onlinePeers,[]);
    assert.deepEqual(status.onlinePeerIps,[]);
  }
  assert.deepEqual(daemon('Running').onlinePeerIps,['100.65.0.2']);
  assert.equal(daemon('Running').connected,true);
});

test('offline rounds leave history and pairing intact; LAN keeps working and only the blocked peers catch up once',async t => {
  t.mock.timers.enable({apis:['setInterval']});
  const {engine,link,calls,state,tick} = await fixture(t,{peers:[peer,lan],auto:true});
  const initial=await state();
  assert.equal(initial.peers[0].connectionIssue,'installed_not_running');
  assert.equal(initial.peers[1].connectionIssue,undefined);
  for (const result of [await engine.testPeer(peer.id),await engine.syncPeer(peer.id),await engine.syncPeer(peer.id,{dryRun:true})]) {
    assert.equal(result.ok,false);
    assert.match(result.error,/Tailscale.*无需重新配对/);
  }
  assert.equal(calls.length,0);
  assert.equal((await state()).history.length,0);
  assert.equal((await tick(60_000)).history[0].peerId,'lan');
  assert.equal((await tick(15_000)).history.length,1);
  link.present=true;
  assert.equal((await tick(15_000)).history.length,1,'a stale adapter does not override the daemon');
  link.status=daemon('Running');
  const restored=await tick(15_000);
  assert.equal(restored.peers[0].lastStatus,'ok');
  assert.equal(restored.peers[0].connectionIssue,undefined);
  assert.deepEqual(calls,[['lan','hello'],['lan','manifest'],['remote','hello'],['remote','manifest']]);
  assert.equal(restored.history.length,2);
  assert.equal(restored.peers[0].id,peer.id);
  assert.deepEqual(restored.config.scopes,scopes);
});

test('disabling auto-sync or disposing the engine cancels catch-up; no CLI does not block manual sync', async t => {
  t.mock.timers.enable({apis:['setInterval']});
  const {engine,link,calls,tick}=await fixture(t,{auto:true});
  await tick(60_000);
  await engine.updateConfig({autoSyncEnabled:false});
  link.status={source:null,connected:false,state:'installed_not_running'};
  link.present=true;
  await tick(90_000);
  assert.equal(calls.length,0);
  assert.equal((await engine.syncPeer(peer.id)).ok,true);
  link.status=daemon('NeedsLogin');
  assert.match((await engine.testPeer(peer.id)).error,/登录/);
  await engine.updateConfig({autoSyncEnabled:true});
  await tick(60_000);
  engine.dispose();
  link.status=daemon('Running');
  t.mock.timers.tick(120_000);
  await wait(0);
  assert.equal(calls.length,2);
});

test('legacy failure times, probes and previews never count as sync successes; identity stays pinned', async t => {
  const history=[{peerId:peer.id,ok:false,finishedAt:20,error:'fetch failed'},{peerId:peer.id,ok:true,finishedAt:10}];
  const {engine,link,state,calls}=await fixture(t,{peers:[{...peer,lastSyncAt:20,lastStatus:'ok'}],history});
  link.status=daemon('Running');
  assert.equal((await engine.testPeer(peer.id)).ok,true);
  assert.equal((await engine.syncPeer(peer.id,{dryRun:true})).ok,true);
  const before=(await state()).peers[0];
  assert.equal(before.lastSyncAt,10);
  assert.equal(before.lastStatus,'error');
  assert.equal(before.lastAttemptAt,20);
  link.fail=true;
  assert.match((await engine.syncPeer(peer.id)).error,/连接设备失败.*Tailscale/);
  const failed=(await state()).peers[0];
  assert.equal(failed.lastSyncAt,10);
  assert.ok(failed.lastAttemptAt>20);
  link.fail=false; link.wrongIdentity=true;
  const n=calls.length;
  assert.match((await engine.syncPeer(peer.id)).error,/身份已变更/);
  assert.equal(calls.length,n+1);
  link.wrongIdentity=false;
  assert.equal((await engine.syncPeer(peer.id)).ok,true);
  const recovered=(await state()).peers[0];
  assert.equal(recovered.lastSyncAt,recovered.lastAttemptAt);
  assert.equal(recovered.lastError,null);
});

test('the active path is not the home DERP; never leak public addresses or claim a path for idle devices', async t => {
  const {state,link} = await fixture(t);
  const client={Online:true,Active:true,Relay:'lax',TailscaleIPs:['100.65.0.2'],CurAddr:'203.0.113.1:3000'};
  async function pathFor(changes) {
    link.status=statusFromCli({BackendState:'Running',Self:{TailscaleIPs:['100.65.0.1']},Peer:{peer:{...client,...changes}}});
    assert.equal(JSON.stringify(link.status).includes('203.0.113.'),false);
    return (await state()).peers[0].connection;
  }
  assert.deepEqual(await pathFor({}),{type:'direct'});
  assert.deepEqual(await pathFor({CurAddr:'',PeerRelay:'203.0.113.2:40000:vni:19'}),{type:'peer-relay'});
  assert.deepEqual(await pathFor({CurAddr:''}),{type:'derp',region:'LAX'});
  assert.equal(await pathFor({Active:false}),undefined);
  assert.equal(await pathFor({Online:false}),undefined);
});

test('an edit takes priority between catch-up writes without resending the old action or starving older logs',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const attempts=[];
  const {root,tick,ctx}=await fixture(t,{auto:true,peers:[lan],transfer:async(route,init)=>{
    const {session}=JSON.parse(init.body);
    attempts.push([route,session.eventCount]);
    if (attempts.length===1) {
      await writeLog('large',true);
      ctx.emit('session/event',{id:'large'},{type:'turn/end'});
      await wait(35);
    }
    return Response.json({ok:true,result:{status:'imported'}});
  }});
  async function writeLog(id,edit=false) {
    const dir=path.join(root,'sessions',projectKey(root),id);
    await mkdir(dir,{recursive:true});
    const header={type:'session',version:4,id,cwd:root,createdAt:1};
    const event={type:'turn/start',time:id==='small'?20:id==='large'?100:10,text:id==='large'?'x'.repeat(90000):''};
    await writeFile(path.join(dir,'session.v4.jsonl'),[header,event,...(edit?[{type:'turn/end',time:120}]:[])].map(x=>JSON.stringify(x)).join('\n')+'\n');
  }
  for (const id of ['large','small','last']) await writeLog(id);
  const finished=await tick(60_000);
  assert.deepEqual(attempts,[['session/small',1],['session/large',2],['session/last',1]]);
  assert.equal(finished.history[0].ok,true);
  assert.equal(finished.history[1].changedOnly,true);
  assert.equal(finished.history[1].pushed.sessions,1);
});

test('six timed-out logs rotate behind untouched sessions without replaying a write in the same round',async t => {
  const attempted=[];
  const {engine,root,state}=await fixture(t,{peers:[lan],transfer:async (route,init)=>{
    assert.equal(init.method,'POST');
    attempted.push(route);
    if (route!=='session/s7') throw new DOMException('timeout','TimeoutError');
    return Response.json({ok:true,result:{status:'imported'}});
  }});
  for (let i=1;i<=7;i++) {
    const id=`s${i}`, dir=path.join(root,'sessions',projectKey(root),id);
    await mkdir(dir,{recursive:true});
    const header={type:'session',version:4,id,cwd:root,createdAt:1};
    await writeFile(path.join(dir,'session.v4.jsonl'),`${JSON.stringify(header)}\n${JSON.stringify({type:'turn/start',time:100-i})}\n`);
  }
  assert.equal((await state()).summary.sessionCount,7);
  for (let i=0;i<2;i++) {
    const result=await engine.syncPeer(lan.id);
    assert.equal(result.ok,false);
    assert.equal(result.pending,7);
    assert.equal(result.notes.length,3);
    assert.match(result.notes[0],/传输会话超时/);
  }
  const preview=await engine.syncPeer(lan.id,{dryRun:true});
  assert.equal(preview.items[0].id,'s7');
  const result=await engine.syncPeer(lan.id);
  assert.equal(result.pushed.sessions,1);
  assert.equal(result.pending,6);
  assert.deepEqual(attempted,[1,2,3,4,5,6,7,1,2,3].map(i=>`session/s${i}`));
});

test('local publisher builds do not access GitHub, provision signing keys or replace releases', async t => {
  const root=await temp(t);
  await writeFile(path.join(root,'package.json'),JSON.stringify({version:'1.7.0+local.1'}));
  const never=()=>assert.fail('local testing must not publish');
  const channel=createUpdateChannel({dir:root,packageDir:root,getConfig:()=>({mode:'publish',transport:'github'}),getGithubToken:never,githubRequest:never});
  assert.equal((await channel.check()).phase,'local');
  assert.deepEqual(await readdir(root),['package.json']);
});
