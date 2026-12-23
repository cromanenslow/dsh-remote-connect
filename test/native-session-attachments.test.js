// Run with the Node runtime used by DSH: node --test test/native-session-attachments.test.js
// Set DSH_INSTALL_DIR if the npm-installed `dsh` is not on PATH.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { createSyncEngine } from '../lib/sync-engine.js';
import { importSessionTransferPayload, readSessionTransferPayload, scanLocalSessions, repairLegacySyncedSessions } from '../lib/sessions-sync.js';
import { sessionAttachmentRefs } from '../lib/session-attachments.js';

const { env } = process;
const execFileAsync = promisify(execFile);
const cliName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
const cli = (env.PATH || '').split(path.delimiter).filter(Boolean)
  .map(folder => path.join(folder, cliName)).find(existsSync);
const installDir = env.DSH_INSTALL_DIR || (cli && process.platform !== 'win32'
  ? path.dirname(path.dirname(await realpath(cli))) : undefined);
assert.ok(installDir, 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package directory');
const requireDSH = createRequire(path.join(installDir, 'package.json'));
const nativeURL = name => pathToFileURL(requireDSH.resolve(`@deepseek-ai/${name}`)).href;
const native = name => import(nativeURL(name));
const { Context } = await native('cordis');
const attachmentModuleURL = nativeURL('dsh-attachment-local');
const { LocalAttachmentStore } = await native('dsh-attachment-local');
const { JsonlSessionPersistence } = await native('dsh-session-persistence-jsonl');
const { SESSION_FORMAT_VERSION } = await native('dsh-session');
const { createSystemMessage, createUserMessage } = await native('dsh-llm/message');
// The bundle normally resolves this against the DSH CLI, not Node's test worker.
// Point both the store and the writer at exactly the same installed native module.
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-attachment-local') return nextResolve(attachmentModuleURL, context);
  return nextResolve(specifier, context);
} });
test.after(() => hooks.deregister());

const fixtureImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWM4kKBwIEGBAUIBACWOBQHzNCW5AAAAAElFTkSuQmCC', 'base64');
const fixtureFile = Buffer.from('native attachment regression fixture\n');
const visionTarget = { width: 32, height: 32, maxImageBytes: 65536, imageTargetBytes: 65536 };
const historicalModel = { provider: 'fixture-vision', model: 'fixture-model' };
const readFileChunks = async (store, ref) => {
  const chunks = [];
  for await (const chunk of store.readFileStream(ref)) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

function turnEvents(seq, time, turn, content) {
  const step = 1;
  const event = (type, data, extras) => ({ type, seq: seq++, time: time++, data, ...extras });
  return [event('turn/start', { turn }), event('step/start', { turn, step }),
    ...(turn === 1 ? [event('system/message', { turn, step, message: createSystemMessage('Fixture system prompt') },
      { surfaceOp: 'append' })] : []),
    event('user/message', createUserMessage({ content, source: { kind: 'user' } }), { surfaceOp: 'append' }),
    ...(turn === 1 ? [event('request/header', { header: { config: historicalModel }, reason: 'initial' })] : []),
    event('step/end', { turn, step }), event('turn/end', { turn, reason: { kind: 'completed' } })];
}

async function writeNativeLog(device, header, events) {
  const handle = events[0].seq === 0 ? await device.persistence.create(header)
    : await device.persistence.open(header.id, 'write');
  try { await handle.append(events); }
  finally { await handle.close(); }
}

async function readNativeLog(device, id) {
  const handle = await device.persistence.open(id, 'read');
  try { return { header: handle.header, ...(await handle.read(0)), inheritedEventCount: handle.inheritedEventCount }; }
  finally { await handle.close(); }
}

async function fixture(t) {
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(tmp, 'dsh-attachment-test-'));
  const engines = [];
  t.after(async () => {
    for (const engine of engines) engine.dispose();
    assert.equal(path.dirname(root), tmp);
    assert.match(path.basename(root), /^dsh-attachment-test-/);
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const device = async name => {
    const home = path.join(root, name), cwd = path.join(home, 'workspace');
    const state = path.join(home, 'state', 'dsh-cross-sync');
    await mkdir(cwd, { recursive: true });
    await mkdir(state, { recursive: true });
    const ctx = new Context();
    return { name, home, cwd, state, store: new LocalAttachmentStore(ctx, { dshHome: home }),
      persistence: new JsonlSessionPersistence(ctx, { root: path.join(home, 'sessions') }) };
  };
  const [source, target] = await Promise.all([device('source'), device('target')]);
  const id = 'attachment-regression-fixture';
  const image = await source.store.saveImage({ data: fixtureImage, mediaType: 'image/png', name: 'fixture.png' });
  const file = await source.store.saveFile({ name: 'fixture.txt', data: fixtureFile });
  const secondFileName = await source.store.saveFile({ name: 'same-content.txt', data: fixtureFile });
  const content = [{ type: 'text', text: 'Earlier fixture prompt' }, { type: 'image', attachment: image },
    { type: 'file', attachment: file }, { type: 'file', attachment: secondFileName }];
  const createdAt = Date.now();
  await writeNativeLog(source, { id, cwd: source.cwd, version: SESSION_FORMAT_VERSION,
    createdAt, isSeeded: false, delegationDepth: 0 }, turnEvents(0, createdAt, 1, content));
  return { root, engines, source, target, id, image, file, secondFileName };
}

const options = device => ({ dshHome: device.home, attachmentStore: device.store,
  workspaceMappings: [{ key: 'fixture', localPath: device.cwd }] });
async function entry(device, id) {
  const { sessions } = await scanLocalSessions({ ...options(device), withAttachments: true, onlyId: id });
  assert.equal(sessions.length, 1);
  return sessions[0];
}

async function legacyCopy(source, target, id) {
  const oldLog = await readNativeLog(source, id);
  const handle = await target.persistence.create({ ...oldLog.header, cwd: target.cwd });
  try { await handle.append(oldLog.events); }
  finally { await handle.close(); }
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function peerEngines(f) {
  // Reserve the ports together so the kernel cannot give both ends the same port.
  const reservations = [createServer(), createServer()];
  const [sourcePort, targetPort] = await Promise.all(reservations.map(listen));
  const legacyToken = 'fixture-legacy-only';
  const pairToken = 'fixture-private-pair';
  const peer = { id: 'fixture-peer', name: f.source.name, deviceId: f.source.name,
    url: `http://127.0.0.1:${sourcePort}`, enabled: true };
  async function prepare(device, port, config, secrets) {
    await writeFile(path.join(device.state, 'config.json'), JSON.stringify({ deviceId: device.name,
      deviceName: device.name, listenHost: '127.0.0.1', listenPort: port, discoveryPort: port,
      autoSyncEnabled: false, scopes: { sessions: true, skills: false, models: false },
      workspaceMappings: options(device).workspaceMappings, ...config }));
    await writeFile(path.join(device.state, 'secrets.json'), JSON.stringify({ serverToken: legacyToken, ...secrets }));
    const previous = env.DSH_HOME;
    let engine;
    try {
      env.DSH_HOME = device.home;
      engine = createSyncEngine({ get: key => key === 'attachments' ? device.store : undefined });
      f.engines.push(engine);
    } finally { if (previous === undefined) delete env.DSH_HOME; else env.DSH_HOME = previous; }
    return engine;
  }
  let source, target;
  try {
    source = await prepare(f.source, sourcePort,
      { authorizedClients: [{ id: 'fixture-client', deviceId: f.target.name, name: f.target.name }] },
      { clientTokens: { 'fixture-client': pairToken } });
    target = await prepare(f.target, targetPort, { peers: [peer] }, { peerTokens: { [peer.id]: pairToken } });
  } finally { await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve)))); }
  await Promise.all([source.start(), target.start()]);
  return { sync: options => target.syncPeer(peer.id, { scope: 'sessions', ...options }),
    request: (suffix, token = pairToken) => fetch(`${peer.url}/sync/v1/${suffix}`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
    }), legacyToken };
}

async function assertAttachmentReadback({ source, target, image, file, secondFileName }) {
  const expected = await source.store.readImage(image);
  assert.deepEqual((await target.store.readImage(image)).data, expected.data);
  const prepared = await target.store.readImageRequest(image, visionTarget);
  assert.equal(prepared.attachment.attachmentId, image.attachmentId);
  assert.equal(prepared.width, image.width);
  assert.equal(prepared.height, image.height);
  assert.ok(prepared.data.byteLength > 0);
  for (const ref of [file, secondFileName]) assert.deepEqual(await readFileChunks(target.store, ref), fixtureFile);
}

test('new peer import restores exact image bytes and both file aliases before native reopen', async t => {
  const f = await fixture(t);
  const { source, target, id } = f;
  const peer = await peerEngines(f);
  const result = await peer.sync();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pulled.sessions, 1);
  const saved = await readNativeLog(target, id);
  const original = await readNativeLog(source, id);
  assert.equal(saved.header.cwd, target.cwd);
  assert.deepEqual(saved.events, original.events);
  assert.equal((await entry(target, id)).contentHash, (await entry(source, id)).contentHash);
  await assertAttachmentReadback(f);
});

test('a text follow-up does not download previously synced files or images again', async t => {
  const f = await fixture(t);
  const {source, id} = f, peer = await peerEngines(f);
  const originalFetch = globalThis.fetch, embedded = [], deltas = [];
  t.mock.method(globalThis,'fetch',async (url,init) => {
    const response = await originalFetch(url,init);
    if (new URL(url).pathname.endsWith(`/session/${id}`)) {
      const { session } = await response.clone().json();
      embedded.push(session.attachments?.length ?? 0);
      deltas.push(session.delta?.eventCount ?? null);
    }
    return response;
  });
  assert.equal((await peer.sync()).ok,true);
  const log=await readNativeLog(source,id);
  await writeNativeLog(source,log.header,turnEvents(log.events.length,log.events.at(-1).time+1,2,[{type:'text',text:'Just text'}]));
  const result=await peer.sync();
  assert.equal(result.ok,true,result.error);
  assert.equal(result.pulled.sessions,1);
  assert.deepEqual(embedded,[3,0]);
  assert.deepEqual(deltas,[null,log.events.length]);
  await assertAttachmentReadback(f);
});

test('legacy detection, backup and native reopen preserve the log; the settings cache notices a rewrite', async t => {
  const {source,id}=await fixture(t);
  const before=await readNativeLog(source,id), file=(await entry(source,id)).filePath;
  const summaryCache=new Map();
  const summary=async()=> (await scanLocalSessions({...options(source),summaryCache})).sessions[0];
  assert.equal((await summary()).legacyFrame,false);
  const single=zstdCompressSync(zstdDecompressSync(await readFile(file)));
  await writeFile(file,single);
  assert.equal((await summary()).legacyFrame,true);
  assert.equal((await summary()).legacyFrame,true);
  const ws={path:source.cwd,sessionIds:[],async attachSession(sessionId){this.sessionIds.push(sessionId);}};
  const settings={...options(source),workspaceRegistry:{list:async()=>[ws]}};
  const busy=await repairLegacySyncedSessions({...settings,agents:{get:()=>true}});
  assert.equal(busy.skippedActive,1);
  assert.deepEqual(await readFile(file),single);
  const unknown=await repairLegacySyncedSessions({...settings,agents:{list:()=>{throw new Error('not ready');}}});
  assert.equal(unknown.failed,1);
  assert.deepEqual(await readFile(file),single);
  const result=await repairLegacySyncedSessions({...settings,agents:{list:()=>[]}});
  assert.deepEqual(result,{repaired:1,attached:1,skippedActive:0,failed:0,errors:[]});
  const backup=path.join(source.state,'session-frame-backups',path.relative(path.join(source.home,'sessions'),file));
  assert.deepEqual(await readFile(backup),single);
  assert.equal((await summary()).legacyFrame,false);
  assert.deepEqual(await readNativeLog(source,id),before);
  assert.equal((await repairLegacySyncedSessions(settings)).repaired,0);
});

test('equal logs backfill attachments without publishing a replacement log', async t => {
  const f = await fixture(t);
  const { source, target, id, image } = f;
  await legacyCopy(source, target, id);
  const before = await entry(target, id);
  const bytes = await readFile(before.filePath);
  assert.equal(before.contentHash, (await entry(source, id)).contentHash);
  assert.equal(before.attachments.absent.length, 3);
  await assert.rejects(target.store.readImageRequest(image, visionTarget), { code: 'ATTACHMENT_NOT_FOUND' });
  const peer = await peerEngines(f);
  const result = await peer.sync();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pulled.attachments, 3);
  assert.equal(result.pulled.sessions + result.pushed.sessions, 0);
  assert.deepEqual(await readFile(before.filePath), bytes);
  assert.deepEqual((await entry(target, id)).attachments.absent, []);
  await assertAttachmentReadback(f);
  const again = await peer.sync();
  assert.equal(again.ok, true, again.error);
  assert.equal(again.pulled.attachments + again.pushed.attachments, 0);
});

test('stalled attachment repairs do not starve unrelated logs; after recovery the merged log has no repeated objects', async t => {
  const f = await fixture(t);
  const { source, target, id } = f;
  await legacyCopy(source, target, id);
  const log = await readNativeLog(source, id), next = log.events.at(-1).time + 10;
  await writeNativeLog(source, log.header, turnEvents(log.events.length, next, 2, [{type:'text', text:'next turn'}]));
  const other = 'unrelated-text';
  await writeNativeLog(source, { ...log.header, id: other }, turnEvents(0, next, 1, [{type:'text', text:'small'}]));
  const peer = await peerEngines(f), original = globalThis.fetch, logs = [];
  let stalled = true;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const route = new URL(url).pathname;
    if (stalled && route.includes('/session-attachment/')) throw new DOMException('timeout', 'TimeoutError');
    const response = await original(url, init);
    if (route.includes('/session/')) {
      const { session } = await response.clone().json();
      logs.push([session.id,session.attachments.length]);
    }
    return response;
  });
  const previous = await peer.sync();
  assert.equal(previous.pending, 5);
  assert.deepEqual(logs, []);
  const retry = await peer.sync();
  assert.equal(retry.pending, 4);
  assert.deepEqual(logs, [[other,0]]);
  assert.equal((await readNativeLog(target, id)).events.length,log.events.length);
  stalled = false;
  const restored = await peer.sync();
  assert.equal(restored.ok, true, restored.error);
  assert.equal(restored.pulled.attachments, 3);
  assert.deepEqual(logs, [[other,0],[id,0]]);
  assert.deepEqual((await readNativeLog(source, id)).events, (await readNativeLog(target, id)).events);
  await assertAttachmentReadback(f);
});

test('divergent logs backfill the original before retaining the other branch as a fork', async t => {
  const f = await fixture(t);
  const { source, target, id } = f;
  await legacyCopy(source, target, id);
  const original = await readNativeLog(source, id);
  const nextTime = original.events.at(-1).time + 1;
  await writeNativeLog(target, original.header, turnEvents(original.events.length, nextTime, 2, [
    { type: 'text', text: 'receiver branch' },
  ]));
  await writeNativeLog(source, original.header, turnEvents(original.events.length, nextTime + 100, 2, [
    { type: 'text', text: 'sender branch' },
  ]));
  const before = await entry(target, id);
  const bytes = await readFile(before.filePath);
  const peer = await peerEngines(f);
  const result = await peer.sync();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pulled.attachments, 3);
  assert.equal(result.forkedSessions, 1);
  assert.deepEqual(await readFile(before.filePath), bytes);
  const originals = await scanLocalSessions(options(target));
  const fork = originals.sessions.find(row => row.id !== id);
  assert.ok(fork, 'the competing branch must be persisted separately');
  assert.deepEqual((await readNativeLog(target, fork.id)).events, (await readNativeLog(source, id)).events);
  await assertAttachmentReadback(f);
});

test('a real headless plain-text resume replays the repaired historical image over loopback', { timeout: 50000 }, async t => {
  const f = await fixture(t);
  const { root, source, target, id } = f;
  await legacyCopy(source, target, id);
  const received = [];
  const modelServer = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const part of req) body += part;
    received.push(JSON.parse(body));
    const chunk = (delta, finish_reason) => JSON.stringify({ id: 'fixture-response', object: 'chat.completion.chunk',
      created: 1, model: historicalModel.model, choices: [{ index: 0, delta, finish_reason }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${chunk({ role: 'assistant', content: 'fixture resume completed' }, null)}\n\ndata: ${chunk({}, 'stop')}\n\ndata: [DONE]\n\n`);
  });
  const port = await listen(modelServer);
  t.after(() => new Promise(resolve => { modelServer.close(resolve); modelServer.closeAllConnections(); }));
  const overlay = path.join(root, 'vision-fixture.yml');
  await writeFile(overlay, `- id: agent-default-model
  config:
    provider: ${historicalModel.provider}
    model: ${historicalModel.model}
- id: llm-pi-ai
  config:
    providers:
      ${historicalModel.provider}:
        api: openai-completions
        apiKeyEnv: DSH_FIXTURE_VISION_KEY
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: ${historicalModel.model}
            input: [text, image]
            contextWindow: 32768
            maxTokens: 1024
- id: session-title-llm
  disabled: true
`);
  async function resume(prompt) {
    const childEnv = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].flatMap(name =>
      env[name] === undefined ? [] : [[name, env[name]]]));
    const args = [path.join(installDir, 'lib', 'bin.js'), '--profile', 'headless', '--patch', overlay,
      '--session-id', id, '--json', prompt];
    let run;
    try {
      run = await execFileAsync(process.execPath, args, { cwd: target.cwd, timeout: 18000,
        env: { ...childEnv, HOME: target.home, USERPROFILE: target.home, DSH_HOME: target.home,
          DSH_TELEMETRY_DISABLED: '1', DSH_FIXTURE_VISION_KEY: 'fixture-only-not-a-real-key' } });
    } catch (error) { run = error; }
    const stream = run.stdout?.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const final = stream?.at(-1);
    assert.equal(final?.type, 'final', JSON.stringify({ stdout: run.stdout, stderr: run.stderr, error: run.message }));
    assert.equal(final.sessionId, id);
    return { ...final, exitCode: typeof run.code === 'number' ? run.code : 0 };
  }
  const failure = await resume('Plain text before backfill');
  assert.equal(failure.exitCode, 1);
  assert.equal(failure.reason?.error?.code, 'ATTACHMENT_NOT_FOUND', JSON.stringify(failure));
  assert.equal(received.length, 0, 'provider should not be reached when historical attachment is missing');
  assert.notEqual((await entry(target, id)).contentHash, (await entry(source, id)).contentHash);
  const peer = await peerEngines(f);
  const backfill = await peer.sync();
  assert.equal(backfill.ok, true, backfill.error);
  assert.equal(backfill.pulled.attachments, 3);
  assert.equal(backfill.pushed.sessions, 1, 'receiver log advanced by the failed plain-text round');
  const beforeResume = await readNativeLog(target, id);

  const succeeded = await resume('Plain text after backfill');
  assert.equal(succeeded.exitCode, 0);
  assert.equal(succeeded.reason?.kind, 'completed');
  assert.equal(succeeded.text, 'fixture resume completed');
  assert.equal(received.length, 1);
  const wireParts = received[0].messages.flatMap(msg => Array.isArray(msg.content) ? msg.content : []);
  assert.ok(wireParts.some(part => part.type === 'image_url' && /^data:image\//.test(part.image_url.url)),
    'the fake provider must receive a real encoded historical image, not just a text placeholder');
  const after = await readNativeLog(target, id);
  assert.deepEqual(after.events.slice(0, beforeResume.events.length), beforeResume.events);
  const newEvents = after.events.slice(beforeResume.events.length);
  assert.ok(newEvents.some(ev => ev.type === 'request/header' && ev.data.reason === 'resume'));
  assert.deepEqual(newEvents.filter(ev => ev.type === 'turn/end').map(ev => ev.data.reason), [{ kind: 'completed' }]);
});

test('tampered, unreferenced, and unauthenticated attachment payloads are rejected', async t => {
  const f = await fixture(t);
  const { source, target, id, image } = f;
  const sourceEntry = await entry(source, id);
  const payload = await readSessionTransferPayload(sourceEntry, { attachmentStore: source.store, includeAttachments: true });
  const altered = structuredClone(payload);
  const changed = Buffer.from(altered.attachments[0].dataBase64, 'base64');
  changed[0] ^= 1;
  altered.attachments[0].dataBase64 = changed.toString('base64');
  const importOptions = { ...options(target), allowAttachmentPayload: true };
  await assert.rejects(importSessionTransferPayload(altered, importOptions), /integrity verification/);
  const unknownKey = '0'.repeat(64);
  await assert.rejects(importSessionTransferPayload({ ...payload,
    attachments: [...payload.attachments, { key: unknownKey, dataBase64: 'YQ==' }] }, importOptions), /not referenced/);
  await assert.rejects(importSessionTransferPayload(payload, options(target)), /private network/);
  assert.equal((await scanLocalSessions(options(target))).sessions.length, 0);
  await assert.rejects(target.store.readImage(image), { code: 'ATTACHMENT_NOT_FOUND' });
  const peer = await peerEngines(f);
  const unknown = await peer.request(`session-attachment/${id}/${unknownKey}`);
  assert.equal(unknown.status, 404);
  await unknown.body.cancel();
  const unpaired = await peer.request(`session-attachment/${id}/${payload.attachments[0].key}`, peer.legacyToken);
  assert.equal(unpaired.status, 403);
  await unpaired.body.cancel();
});

test('V4 collector reads declared carriers and ignores opaque impostors', () => {
  const block = digit => ({ type: 'image', attachment: { attachmentId: `sha256:${digit.repeat(64)}`,
    mediaType: 'image/png', bytes: 10, width: 1, height: 1 } });
  const completed = digit => ({ type: 'chunk', chunk: { type: 'block-end', block: block(digit) } });
  const message = digit => ({ content: [block(digit)] });
  const rows = [
    ['user/message', message('0')], ['tool/ptc-dispatch', message('1')],
    ['system/message', { message: message('2') }], ['developer/message', { message: message('3') }],
    ['tool/result', { message: message('4'), meta: message('f') }], ['team/message/queued', { message: message('5') }],
    ['agent/inbox/spliced', { inserted: [message('6')] }],
    ['compaction/summary', { summary: [block('7')], rawOutput: [block('8')] }],
    ['assistant/message', { message: message('9'), stream: [completed('a'), completed('9')] }],
    ['assistant/attempt', { stream: [completed('b'), { type: 'chunk', chunk: { type: 'block-delta', block: block('f') } }] }],
    ['opaque/third-party', message('f')],
  ];
  const refs = sessionAttachmentRefs(rows.map(([type, data]) => JSON.stringify({ type, data })));
  assert.deepEqual([...refs.values()].map(row => row.ref.attachmentId), [...'0123456789ab'].map(digit => block(digit).attachment.attachmentId));
});
