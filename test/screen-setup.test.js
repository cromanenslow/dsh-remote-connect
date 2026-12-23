import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import * as screenSetupModule from '../lib/screen-setup.js';
import { createScreenSetup, localScreenRequest } from '../lib/screen-setup.js';
import { registerRoutes } from '../index.js';

// 纯合成：插件根与假 HOME 都在临时目录，内置运行时/源码文件全部合成；命令走注入的
// fake `run`（仅 /usr/bin/codesign 两个固定形式），进程走注入的 fake `spawn`，端口走
// 注入的 `portAvailable`。绝不执行真实 codesign/启动任何应用/监听端口/联网/写用户数据。
//
// 合同要点（按当前实现）：start 在子进程 spawn 事件后即返回状态，后续 approval/starting/
// ready/declined/error 结果通过 status().phase 轮询观察；stop 关管道并返回状态，重复 stop
// 幂等；dispose 同步关管道。测试一律轮询到终态，不假设瞬时值。
const ENTRY_REL = 'runtime/darwin-arm64/TailRemote DSH.app/Contents/MacOS/TailRemote';
const INFO_REL = 'runtime/darwin-arm64/TailRemote DSH.app/Contents/Info.plist';
const RUNTIME_WEB_REL = 'runtime/darwin-arm64/TailRemote DSH.app/Contents/Resources/Web/app.js';
const APP_REL = 'runtime/darwin-arm64/TailRemote DSH.app';
const EXEC_NAME = 'TailRemote';
const EXEC_BYTES = Buffer.from('synthetic-builtin-tailremote-executable\n', 'utf8');
const INFO_BYTES = Buffer.from('synthetic-info-plist\n', 'utf8');
const RUNTIME_WEB_BYTES = Buffer.from('synthetic-runtime-web-app\n', 'utf8');
const README_BYTES = Buffer.from('synthetic source readme\n', 'utf8');
const SOURCE_APPJS_BYTES = Buffer.from('// synthetic Mac/web/app.js\n', 'utf8');
const LICENSE_BYTES = Buffer.from('synthetic source license\n', 'utf8');
const CDHASH = '0123456789abcdef0123456789abcdef01234567'; // 40 位小写 hex
const ROOT = '/api/plugins/dsh-cross-sync';
const OWNER = { principal: { kind: 'owner' } };

const SOURCE_FILES = {
  LICENSE: LICENSE_BYTES,
  'Mac/web/app.js': SOURCE_APPJS_BYTES,
  'README.md': README_BYTES,
};
const RUNTIME_FILES = {
  [INFO_REL]: INFO_BYTES,
  [ENTRY_REL]: EXEC_BYTES,
  [RUNTIME_WEB_REL]: RUNTIME_WEB_BYTES,
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const goodDisplay = (cdhash = CDHASH) => `Identifier=local.dsh.tailremote\nCDHash=${cdhash}\n`;
const makeAssets = ({ cdhash = CDHASH } = {}) => ({
  source: Object.fromEntries(Object.entries(SOURCE_FILES).map(([rel, buf]) => [rel, sha256(buf)])),
  runtime: {
    'darwin-arm64': {
      entry: ENTRY_REL,
      cdhash,
      files: Object.fromEntries(Object.entries(RUNTIME_FILES).map(([rel, buf]) => [rel, sha256(buf)])),
    },
  },
});

// ---- fake run：除固定的 codesign --verify / --display 外一律抛错 ----
function makeFakeRun(calls, cfg = {}) {
  return async (file, args, options) => {
    calls.push({ file, args: [...args], options });
    if (file !== '/usr/bin/codesign') throw new Error(`unexpected command: ${file}`);
    if (args[0] === '--verify') {
      if (cfg.verifyError) throw new Error('synthetic codesign verify failure');
      return { stdout: '', stderr: '' };
    }
    if (args[0] === '--display') {
      return { stdout: '', stderr: cfg.displayStderr ?? goodDisplay(cfg.cdhash ?? CDHASH) };
    }
    throw new Error(`unexpected codesign args: ${args.join(' ')}`);
  };
}

// ---- fake spawn：EventEmitter 子进程，stdin/stdout 为真实流，成功经 queueMicrotask 发 spawn ----
function makeFakeSpawn(calls, cfg) {
  return function fakeSpawn(file, args, options) {
    const call = {
      file, args: [...(args ?? [])], options, child: null,
      killCalls: [], stdinEndCalls: 0, stdinDestroyCalls: 0, prompts: [],
      exited: false, exitCode: undefined, exitSignal: undefined, exitScheduled: false,
    };
    calls.push(call);
    if (cfg.throwSync) throw new Error('synthetic spawn throw');

    const child = new EventEmitter();
    call.child = child;
    child.pid = 42000 + calls.length;
    child.killed = false;
    child.exitCode = null;
    child.signalCode = null;

    const stdout = new Readable({ read() {} });
    const stdin = new Writable({
      write(chunk, encoding, cb) { call.prompts.push(chunk.toString()); cb(); },
      final(cb) { cb(); },
    });
    stdin.on('error', () => {});
    const origEnd = stdin.end.bind(stdin);
    stdin.end = (...a) => { call.stdinEndCalls += 1; return origEnd(...a); };
    const origDestroy = stdin.destroy.bind(stdin);
    stdin.destroy = (...a) => { call.stdinDestroyCalls += 1; return origDestroy(...a); };

    let exited = false;
    let stdoutEnded = false;
    function emitExit(code, signal) {
      if (exited) return;
      exited = true;
      call.exited = true;
      call.exitCode = code;
      call.exitSignal = signal;
      child.exitCode = code;
      child.signalCode = signal;
      if (!stdoutEnded) { stdoutEnded = true; try { stdout.push(null); } catch { /* already ended */ } }
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    }
    function scheduleExit(code, signal, delay = 0) {
      if (exited || call.exitScheduled) return;
      call.exitScheduled = true;
      if (delay > 0) setTimeout(() => emitExit(code, signal), delay);
      else queueMicrotask(() => emitExit(code, signal));
    }
    call.forceExit = (code = 1, signal = null) => emitExit(code, signal);
    call.scheduleExit = scheduleExit;

    // 父管道关闭即视为应用按父进程退出约定收尾（impl 的 stop/dispose 关管道后可等待 close）。
    stdin.on('finish', () => scheduleExit(0, null, cfg.stdinEndExitDelayMs ?? 10));
    stdin.on('close', () => scheduleExit(0, null, cfg.stdinEndExitDelayMs ?? 10));

    child.kill = (signal) => {
      call.killCalls.push(signal ?? null);
      child.killed = true;
      if (!exited && !cfg.killNeverExits) scheduleExit(null, signal ?? 'SIGTERM', cfg.killDelayMs ?? 0);
      return !exited;
    };
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = null; // stdio: ['pipe','pipe','ignore']

    const safePush = (data) => {
      if (exited || stdoutEnded) return;
      stdout.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    };
    call.pushRaw = safePush;
    call.pushMarker = (mark) => safePush(mark.startsWith('DSH_SCREEN:') ? mark : `DSH_SCREEN:${mark}\n`);

    (async () => {
      if (cfg.emitError) {
        // 真实 spawn 失败时 pid 未定；impl 据此清理 child。
        queueMicrotask(() => { child.pid = undefined; child.emit('error', new Error('synthetic spawn error')); });
        return;
      }
      if (cfg.spawnGate) await cfg.spawnGate;
      queueMicrotask(() => child.emit('spawn'));
      if (cfg.marksDelayMs) await new Promise((r) => setTimeout(r, cfg.marksDelayMs));
      if (cfg.gate) await cfg.gate;
      for (const mark of cfg.marks ?? []) {
        if (exited) return;
        if (Array.isArray(mark)) {
          for (const chunk of mark) safePush(chunk);
        } else if (typeof mark === 'string' && mark.includes('\n')) {
          safePush(mark);
        } else {
          safePush(`DSH_SCREEN:${mark}\n`);
        }
        if (cfg.markDelayMs) await new Promise((r) => setTimeout(r, cfg.markDelayMs));
      }
      // 延迟退出：给 stdout 数据被消费留出时间窗（真实应用打印标记后再自行退出亦有间隔）。
      if (cfg.afterMarks === 'exit0') scheduleExit(0, null, cfg.afterMarksDelayMs ?? 25);
      else if (cfg.afterMarks === 'exit1') scheduleExit(1, null, cfg.afterMarksDelayMs ?? 25);
      // 默认 stay：保持运行，直到 stdin 关闭或被 kill（与真实组件模式一致）。
    })();
    return child;
  };
}

async function writeTreeFile(abs, bytes, mode) {
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
  if (mode !== undefined) await chmod(abs, mode);
}

async function plantAppFolder(folder, name, markerBytes) {
  const app = path.join(folder, name);
  await writeTreeFile(path.join(app, 'Contents', 'MacOS', EXEC_NAME), markerBytes);
  return app;
}

async function makeFixture(t, opts = {}) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-screen-setup-')));
  t.after(async () => { await rm(base, { recursive: true, force: true }); });

  const root = path.join(base, 'plugin'); // 绝对 realpath（base 已 realpath 且无符号链接分量）
  const screenDir = path.join(root, 'screen');
  const home = path.join(base, 'home'); // 外置假 HOME，与插件根分离
  const systemApplications = path.join(base, 'system-applications');
  await mkdir(screenDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(systemApplications, { recursive: true });

  const omitSource = new Set(opts.omitSource ?? []);
  for (const [rel, bytes] of Object.entries(SOURCE_FILES)) {
    if (omitSource.has(rel)) continue;
    await writeTreeFile(path.join(screenDir, rel), opts.sourceBytes?.[rel] ?? bytes);
  }
  const omitRuntime = new Set(opts.omitRuntime ?? []);
  for (const [rel, bytes] of Object.entries(RUNTIME_FILES)) {
    if (omitRuntime.has(rel)) continue;
    const mode = rel === ENTRY_REL ? (opts.entryMode ?? 0o755) : undefined;
    await writeTreeFile(path.join(screenDir, rel), opts.runtimeBytes?.[rel] ?? bytes, mode);
  }

  const appsDir = path.join(home, 'Applications');
  for (const [kind, name] of opts.plantExternal ?? []) {
    const folder = kind === 'system' ? systemApplications : appsDir;
    await mkdir(folder, { recursive: true });
    await plantAppFolder(folder, name, Buffer.from(`external-marker-${name}\n`));
  }

  const runCalls = [];
  const spawnCalls = [];
  const runCfg = { ...(opts.runCfg ?? {}) };
  const spawnCfg = { marks: ['approval', 'starting', 'ready'], ...(opts.spawnCfg ?? {}) };
  const portState = { value: opts.portAvailableValue ?? true, calls: 0 };
  const run = makeFakeRun(runCalls, runCfg);
  const spawn = makeFakeSpawn(spawnCalls, spawnCfg);
  const portAvailable = async () => {
    portState.calls += 1;
    return portState.value;
  };

  const screens = [];
  function spawnScreen(assets) {
    const screen = createScreenSetup(root, {
      platform: opts.platform ?? 'darwin',
      arch: opts.arch ?? 'arm64',
      home,
      assets: assets ?? makeAssets({ cdhash: opts.cdhash }),
      run,
      spawn,
      systemApplications,
      portAvailable,
    });
    screens.push(screen);
    return screen;
  }
  const screen = spawnScreen(opts.assets);
  t.after(() => {
    for (const s of screens.reverse()) { try { s.dispose?.(); } catch { /* cleanup only */ } }
  });

  const entryAbs = path.join(screenDir, ENTRY_REL);
  const appAbs = path.join(screenDir, APP_REL);
  async function plantExternal(kind, name, markerBytes = Buffer.from(`external-marker-${name}\n`)) {
    const folder = kind === 'system' ? systemApplications : appsDir;
    await mkdir(folder, { recursive: true });
    return plantAppFolder(folder, name, markerBytes);
  }

  return {
    base, root, screenDir, home, systemApplications, appsDir, entryAbs, appAbs,
    runCalls, spawnCalls, runCfg, spawnCfg, portState, screen, spawnScreen, plantExternal,
  };
}

const exists = async (p) => {
  try { await lstat(p); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
};
async function waitFor(pred, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(await pred(), label);
}
async function pollStatus(screen, pred, label) {
  let st;
  await waitFor(async () => { st = await screen.status(true); return pred(st); }, label);
  return st;
}
async function expectScreenError(promise, statusCode, messageRe) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.screenSafe, true, `error must be screenSafe: ${err && err.message}`);
    if (statusCode !== undefined) assert.equal(err.statusCode, statusCode, err.message);
    if (messageRe) assert.match(err.message, messageRe);
    return true;
  });
}
// source() 在实现中抛原始 Error（缺失 ENOENT / sha 变化 / unsafe path），由路由层统一映射 404。
async function expectSourceRejects(promise, messageRe) {
  await assert.rejects(promise, (err) => {
    if (messageRe) assert.match(String(err && err.message), messageRe);
    return true;
  });
}
function phaseIn(st, allowed, label = '') {
  assert.equal(typeof st.phase, 'string', `${label} phase must be a string`);
  assert.ok(allowed.includes(st.phase), `${label} phase=${st.phase} expected one of ${allowed.join(',')}`);
}
const STOPPED_PHASES = ['stopped', 'idle', 'off', 'none'];
const READY_PHASES = ['ready', 'running'];
const waitReady = (screen) => pollStatus(screen, (st) => READY_PHASES.includes(st.phase) && st.running, 'child reaches ready');

function assertCodesignCalls(calls, f) {
  assert.deepEqual(calls.map((c) => c.file), ['/usr/bin/codesign', '/usr/bin/codesign'], 'only codesign may run');
  assert.deepEqual(calls[0].args.slice(0, 2), ['--verify', '--strict']);
  assert.equal(calls[0].args.length, 3);
  assert.ok([f.appAbs, f.entryAbs].includes(calls[0].args[2]), `verify target=${calls[0].args[2]}`);
  assert.deepEqual(calls[1].args.slice(0, 2), ['--display', '--verbose=4']);
  assert.equal(calls[1].args.length, 3);
  assert.ok([f.appAbs, f.entryAbs].includes(calls[1].args[2]), `display target=${calls[1].args[2]}`);
}
function assertSpawnCall(call, f) {
  assert.equal(call.file, f.entryAbs, 'spawn must run the built-in entry from the plugin root');
  assert.deepEqual(call.args, []);
  assert.equal(call.options.env.DSH_SCREEN_COMPONENT, '1');
  assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.ok(call.child, 'fake child recorded');
  assert.equal(typeof call.child.kill, 'function');
  assert.ok(call.child.stdin && call.child.stdout, 'child must expose stdin/stdout pipes');
}

// 极简 ZIP 读取（central directory）：支持 store/deflate，返回条目名（按目录顺序）与内容。
function parseZip(buf) {
  assert.ok(Buffer.isBuffer(buf), 'source() must return a Buffer zip');
  assert.ok(buf.length >= 22, 'zip too short');
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.notEqual(eocd, -1, 'zip EOCD not found');
  const count = buf.readUInt16LE(eocd + 10);
  const dirSize = buf.readUInt32LE(eocd + 12);
  const dirOffset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  const byName = new Map();
  let off = dirOffset;
  for (let n = 0; n < count; n += 1) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, 'central directory signature');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOffset = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, 'local header signature');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = Buffer.from(compressed);
    else if (method === 8) content = inflateRawSync(compressed);
    else assert.fail(`unsupported zip method ${method}`);
    entries.push(name);
    byName.set(name, content);
    off += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(off, dirOffset + dirSize, 'central directory walk must end at EOCD');
  return { entries, byName };
}

async function snapshotTree(dir) {
  let rootInfo;
  try { rootInfo = await lstat(dir); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (!rootInfo) return null;
  const out = {};
  async function walk(abs, rel) {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) { out[rel] = { link: true }; return; }
    if (st.isDirectory()) {
      out[rel] = { dir: true };
      for (const name of (await readdir(abs)).sort()) {
        await walk(path.join(abs, name), rel === '.' ? name : `${rel}/${name}`);
      }
      return;
    }
    if (st.isFile()) {
      out[rel] = { mode: st.mode & 0o777, sha: sha256(await readFile(abs)) };
      return;
    }
    out[rel] = { other: true };
  }
  await walk(dir, '.');
  return out;
}

const VALID_POST_HEADERS = (host) => ({
  origin: `http://${host}`,
  'sec-fetch-site': 'same-origin',
});

function makeReq(opts = {}) {
  const { method = 'GET', host = '127.0.0.1:3080', remoteAddress = '127.0.0.1', headers = {} } = opts;
  return {
    method,
    headers: { host, ...headers },
    socket: Object.hasOwn(opts, 'socket') ? opts.socket : { remoteAddress },
  };
}

// ---- 导出 API 稳定 ----

test('screen setup exposes a synchronous busy gate for code updates', async (t) => {
  assert.deepEqual(Object.keys(screenSetupModule).sort(), ['createScreenSetup', 'localScreenRequest']);
  const f = await makeFixture(t);
  const methods = ['action', 'dispose', 'isBusy', 'source', 'status'];
  assert.deepEqual(Object.keys(f.screen).sort(), methods);
  for (const key of methods) assert.equal(typeof f.screen[key], 'function', key);
  assert.equal(f.screen.isBusy(), false);

  // 空 assets：无源码、无可启动项，且不触发任何命令/进程。
  const bare = f.spawnScreen({ source: {}, runtime: {} });
  const st = await bare.status(true);
  assert.equal(st.hasSource, false);
  assert.equal(st.canStart, false);
  assert.equal(st.running, false);
  assert.equal(f.runCalls.length, 0);
  assert.equal(f.spawnCalls.length, 0);
});

// ---- localScreenRequest：本机归属 + 同源 host 约束（逻辑不变，保留旧检查） ----

test('localScreenRequest read: loopback socket AND loopback host together are required', () => {
  const ok = [
    makeReq({ method: 'GET', host: '127.0.0.1:3080', remoteAddress: '127.0.0.1' }),
    makeReq({ method: 'GET', host: '127.0.0.1', remoteAddress: '::ffff:127.0.0.1' }),
    makeReq({ method: 'HEAD', host: '127.0.0.1:65535', remoteAddress: '127.0.0.1' }),
  ];
  for (const req of ok) assert.equal(localScreenRequest(req), true, JSON.stringify(req));

  const bad = [
    makeReq({ remoteAddress: '203.0.113.9' }), // 外网来源冒充本机 host
    makeReq({ host: 'example.com:3080' }),
    makeReq({ host: 'localhost:3080' }),
    makeReq({ host: '127.0.0.1.evil.example:3080' }),
    makeReq({ host: '127.0.0.10:3080' }),
    makeReq({ host: '127.0.0.1:123456' }), // 端口超过 5 位
    makeReq({ host: '' }),
    makeReq({ socket: {} }),
    makeReq({ socket: undefined }),
    { method: 'GET', headers: { host: '127.0.0.1:3080' } }, // 无 socket
    { method: 'GET', socket: { remoteAddress: '127.0.0.1' } }, // 无 headers/host
  ];
  for (const req of bad) assert.equal(localScreenRequest(req), false, JSON.stringify(req));

  // 任一代理/转发头出现即视为不可信（含 Tailscale 转发头）。
  for (const h of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'tailscale-service', 'x-real-ip']) {
    const req = makeReq({ headers: { [h]: '203.0.113.9' } });
    assert.equal(localScreenRequest(req), false, h);
  }
});

test('localScreenRequest write: only loopback POST with exact same-origin headers passes; remote POST never passes', () => {
  const host = '127.0.0.1:3080';
  const good = makeReq({ method: 'POST', host, headers: VALID_POST_HEADERS(host) });
  assert.equal(localScreenRequest(good, true), true);

  const bad = [
    makeReq({ method: 'GET', host, headers: VALID_POST_HEADERS(host) }),
    makeReq({ method: 'POST', host, headers: { 'sec-fetch-site': 'same-origin' } }), // 无 origin
    makeReq({ method: 'POST', host, headers: { origin: `https://${host}`, 'sec-fetch-site': 'same-origin' } }),
    makeReq({ method: 'POST', host, headers: { origin: 'http://127.0.0.1:9999', 'sec-fetch-site': 'same-origin' } }),
    makeReq({ method: 'POST', host, headers: { origin: `http://${host}` } }), // 无 sec-fetch-site
    makeReq({ method: 'POST', host, headers: { origin: `http://${host}`, 'sec-fetch-site': 'cross-site' } }),
    makeReq({ method: 'POST', host, headers: { origin: `http://${host}`, 'sec-fetch-site': 'same-site' } }),
    makeReq({ method: 'POST', host, headers: { origin: `http://${host}`, 'sec-fetch-site': 'none' } }),
    // 外网socket + 完美同源 POST 头：绝无权限通过 POST。
    makeReq({ method: 'POST', host, remoteAddress: '203.0.113.9', headers: VALID_POST_HEADERS(host) }),
    makeReq({ method: 'POST', host: 'example.com:3080', headers: { origin: 'http://example.com:3080', 'sec-fetch-site': 'same-origin' } }),
    makeReq({ method: 'POST', host, headers: { ...VALID_POST_HEADERS(host), 'x-forwarded-for': '203.0.113.9' } }),
  ];
  for (const req of bad) assert.equal(localScreenRequest(req, true), false, JSON.stringify(req.headers));
});

// ---- status 合同 ----

test('status: built-in darwin-arm64 is local-startable and idle; remote never canStart', async (t) => {
  const f = await makeFixture(t);
  const st = await f.screen.status(true);
  assert.equal(st.ok, true);
  assert.equal(st.platform, 'darwin');
  assert.equal(st.supported, true);
  assert.equal(st.installed, null);
  assert.equal(st.local, true);
  assert.equal(st.hasSource, true);
  assert.equal(st.canStart, true);
  assert.equal(st.running, false);
  assert.notEqual(st.phase, 'ready');
  phaseIn(st, [...STOPPED_PHASES, 'starting', 'approval'], 'initial');

  const remote = await f.screen.status(false);
  assert.equal(remote.ok, true);
  assert.equal(remote.local, false);
  assert.equal(remote.canStart, false);
  assert.equal(remote.hasSource, true);
  assert.equal(remote.installed, null);
  assert.equal(remote.running, false);

  // status 是只读的：不跑 codesign、不 spawn、不创建 ~/Applications。
  assert.equal(f.runCalls.length, 0);
  assert.equal(f.spawnCalls.length, 0);
  assert.equal(await exists(f.appsDir), false);
});

test('hasSource depends on both marker files existing as regular files with pins present (content sha is checked by source()/start)', async (t) => {
  // 缺任一标志文件
  for (const omit of ['README.md', 'Mac/web/app.js']) {
    const f = await makeFixture(t, { omitSource: [omit] });
    assert.equal((await f.screen.status(true)).hasSource, false, `missing ${omit}`);
  }

  // 标志文件存在但内容被篡改：hasSource 仍为真（sha 在 source()/start 时校验并拒绝）。
  {
    const f = await makeFixture(t, { sourceBytes: { 'README.md': Buffer.alloc(README_BYTES.length, 0x58) } });
    assert.equal((await f.screen.status(true)).hasSource, true);
  }

  // 缺任一标志 pin（或 pin 为空）-> hasSource 假
  const baseAssets = makeAssets();
  const variants = [
    ['missing README pin', (a) => { delete a.source['README.md']; }],
    ['missing app.js pin', (a) => { delete a.source['Mac/web/app.js']; }],
    ['empty README pin', (a) => { a.source['README.md'] = ''; }],
    ['empty source', (a) => { a.source = {}; }],
  ];
  const f = await makeFixture(t);
  for (const [label, mutate] of variants) {
    const assets = structuredClone(baseAssets);
    mutate(assets);
    const s = f.spawnScreen(assets);
    assert.equal((await s.status(true)).hasSource, false, label);
  }
  assert.equal((await f.screen.status(true)).hasSource, true);
});

test('port occupancy only counts as occupied when an external app exists; start always rechecks the port', async (t) => {
  // 无 external、端口被占：status 的 occupied 不成立故 canStart 仍真，
  // 但 start 会复查端口并以 409 拒绝、绝不 spawn。
  const f = await makeFixture(t, { portAvailableValue: false });
  const st = await f.screen.status(true);
  assert.equal(st.installed, null);
  assert.equal(st.supported, true);
  assert.equal(st.canStart, true);
  assert.equal(st.running, false);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.spawnCalls.length, 0);
});

// ---- installed：仅表示磁盘上已有原应用；不修改已有 Apps；端口空闲仍可显式启动内置 ----

test('installed=external for pre-existing apps (user folders and system folder, all known names); remote view masks it', async (t) => {
  const cases = [
    ['home', 'TailRemote DSH.app'],
    ['home', 'TailRemote Private.app'],
    ['home', 'TailRemote.app'],
    ['system', 'TailRemote DSH.app'],
    ['system', 'TailRemote Private.app'],
    ['system', 'TailRemote.app'],
  ];
  for (const [kind, name] of cases) {
    const f = await makeFixture(t, { plantExternal: [[kind, name]] });
    const local = await f.screen.status(true);
    assert.equal(local.installed, 'external', `${kind}/${name}`);
    // 端口空闲时本机仍可启动内置组件（external 只是磁盘现状，不是启动禁令）。
    assert.equal(local.canStart, true, `${kind}/${name}`);
    const remote = await f.screen.status(false);
    assert.equal(remote.installed, null, `${kind}/${name}: remote status does not report installed`);
    assert.equal(remote.canStart, false, `${kind}/${name} (remote view)`);
  }
});

test('installed detection uses injected home, not process.env.HOME', async (t) => {
  const f = await makeFixture(t);
  const decoyHome = path.join(f.base, 'decoy-home');
  await mkdir(path.join(decoyHome, 'Applications'), { recursive: true });
  await plantAppFolder(path.join(decoyHome, 'Applications'), 'TailRemote.app', EXEC_BYTES);

  const savedHome = process.env.HOME;
  process.env.HOME = decoyHome;
  try {
    const st = await f.screen.status(true);
    assert.equal(st.installed, null, 'planted app under env HOME must be ignored');
    assert.equal(st.canStart, true);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});

test('external app present + port occupied blocks canStart and start (old app presumably running)', async (t) => {
  const f = await makeFixture(t, {
    plantExternal: [['home', 'TailRemote.app']],
    portAvailableValue: false,
  });
  const st = await f.screen.status(true);
  assert.equal(st.installed, 'external');
  assert.equal(st.canStart, false);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.spawnCalls.length, 0);
});

// ---- source()：按固定白名单（assets.source 清单）动态zip、逐项校验、不跟链接、不扫描 ----

test('source() returns a dynamically zipped buffer of exactly the whitelisted files, byte-exact', async (t) => {
  const f = await makeFixture(t);
  // 清单外的磁盘文件不得被扫入 zip。
  await writeFile(path.join(f.screenDir, 'secret.txt'), 'do-not-include\n');
  await writeFile(path.join(f.screenDir, 'Mac', 'web', 'evil.js'), 'do-not-include\n');
  await writeFile(path.join(f.screenDir, 'runtime', 'darwin-arm64', 'evil.bin'), 'do-not-include\n');

  const data = await f.screen.source();
  const zip = parseZip(data);
  assert.deepEqual([...zip.entries].sort(), Object.keys(SOURCE_FILES).sort());
  for (const [rel, bytes] of Object.entries(SOURCE_FILES)) {
    assert.equal(Buffer.compare(zip.byName.get(rel), bytes), 0, rel);
  }
  assert.ok(!zip.entries.some((n) => n.includes('secret') || n.includes('evil')));
  assert.ok(!zip.entries.some((n) => n.startsWith('runtime/')), 'runtime binaries are not source');

  // 动态生成且确定性：再次调用得到同一批条目内容；调用方传名也不能穿越。
  const again = parseZip(await f.screen.source('../../etc/passwd'));
  assert.deepEqual(again.entries, zip.entries);
  assert.equal(f.runCalls.length, 0);
  assert.equal(f.spawnCalls.length, 0);
});

test('source() rejects missing, tampered, badly-pinned and symlinked whitelisted files', async (t) => {
  // 缺失 -> ENOENT 原始错误（路由层映射 404）；hasSource 无标志亦为假
  let f = await makeFixture(t, { omitSource: ['README.md'] });
  await expectSourceRejects(f.screen.source(), /ENOENT/);
  assert.equal((await f.screen.status(true)).hasSource, false);

  // 同尺寸内容变化 -> sha 变化错误，绝不返回部分 zip
  f = await makeFixture(t, { sourceBytes: { 'README.md': Buffer.alloc(README_BYTES.length, 0x58) } });
  await expectSourceRejects(f.screen.source(), /已变化/);

  // 非标志白名单文件同样校验：篡改 LICENSE 也拒绝（hasSource 只看标志，仍为真）
  f = await makeFixture(t, { sourceBytes: { LICENSE: Buffer.alloc(LICENSE_BYTES.length, 0x59) } });
  await expectSourceRejects(f.screen.source(), /已变化/);
  assert.equal((await f.screen.status(true)).hasSource, true);

  // pin 与内容不符 -> sha 变化错误
  f = await makeFixture(t);
  const badPin = makeAssets();
  badPin.source['README.md'] = 'ZZZ';
  await expectSourceRejects(f.spawnScreen(badPin).source(), /已变化/);

  // 符号链接指向外部同内容文件也拒绝（不跟链接）；hasSource 对链接标志为假
  f = await makeFixture(t);
  const outside = path.join(f.base, 'outside-readme.md');
  await writeFile(outside, README_BYTES);
  await unlink(path.join(f.screenDir, 'README.md'));
  await symlink(outside, path.join(f.screenDir, 'README.md'));
  assert.equal((await f.screen.status(true)).hasSource, false);
  await expectSourceRejects(f.screen.source(), /unsafe source path/);

  // 标志路径被替换为目录 -> 拒绝
  f = await makeFixture(t);
  await unlink(path.join(f.screenDir, 'Mac', 'web', 'app.js'));
  await mkdir(path.join(f.screenDir, 'Mac', 'web', 'app.js'));
  await expectSourceRejects(f.screen.source(), /unsafe source path/);
});

test('source() rejects a traversal manifest key and never reads outside the screen dir', async (t) => {
  const f = await makeFixture(t);
  const outsideAbs = path.join(f.root, 'outside-source.txt'); // screen 的上一级
  const evilBytes = Buffer.from('evil-outside-bytes\n');
  await writeFile(outsideAbs, evilBytes);
  const assets = makeAssets();
  assets.source['../outside-source.txt'] = sha256(evilBytes); // sha 对得上也不能读
  await expectSourceRejects(f.spawnScreen(assets).source(), /unsafe source path/);
  assert.equal(f.runCalls.length, 0);
  assert.equal(f.spawnCalls.length, 0);
});

// ---- start 成功：codesign 固定命令、spawn 入口/环境/管道、状态转换 ----

test('start spawns the built-in entry after fixed codesign checks; phase progresses to ready', async (t) => {
  const f = await makeFixture(t);
  const before = await f.screen.status(true);
  assert.equal(before.running, false);

  const started = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(started.ok, true);
  assert.equal(started.local, true);
  assert.equal(started.installed, null);
  assert.equal(started.hasSource, true);
  assert.equal(started.running, true);
  phaseIn(started, ['approval', 'starting', ...READY_PHASES], 'at spawn return');
  assert.equal(started.canStart, false, 'running child blocks canStart');

  assertCodesignCalls(f.runCalls, f);
  assert.equal(f.spawnCalls.length, 1);
  assertSpawnCall(f.spawnCalls[0], f);

  const ready = await waitReady(f.screen);
  phaseIn(ready, READY_PHASES, 'ready polled');
  const remoteMid = await f.screen.status(false);
  assert.equal(remoteMid.running, true, 'running reflects the local child even in remote view');
  assert.equal(remoteMid.canStart, false);
});

test('only local explicit requests can open the missing macOS permission, never grant it', async t => {
  const f=await makeFixture(t);
  const action=(target,local=true)=>f.screen.action({action:target,confirm:true},local);
  await expectScreenError(action('screen'),409);
  await action('start');await waitReady(f.screen);
  const p=f.spawnCalls[0];
  await expectScreenError(action('control'),409);
  p.child.stdout.push('DSH_SCREEN:permissions-00\n');
  await pollStatus(f.screen,s=>s.permissions?.screen===false,'TCC ready');
  assert.equal((await f.screen.status(false)).permissions,undefined);
  await expectScreenError(action('screen',false),403);
  await expectScreenError(action('control',false),403);
  assert.deepEqual(p.prompts,[]);
  assert.equal((await action('screen')).permissions.screen,false);
  await action('control');
  assert.deepEqual(p.prompts,['S','C']);
  p.child.stdout.push('DSH_SCREEN:permissions-11\n');
  await pollStatus(f.screen,s=>s.permissions?.control,'updated');
  await expectScreenError(action('control'),409);
  await expectScreenError(action('screen'),409);
  assert.deepEqual(p.prompts,['S','C']);
  f.screen.dispose();
});

test('entry without any execute bit is refused before codesign and spawn (409, mode untouched)', async (t) => {
  const f = await makeFixture(t, { entryMode: 0o644 });
  assert.equal((await lstat(f.entryAbs)).mode & 0o777, 0o644);
  // bundled 只看入口存在性；执行位在 start 的校验阶段把关。
  assert.equal((await f.screen.status(true)).canStart, true);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.runCalls.length, 0, 'no codesign for a non-executable entry');
  assert.equal(f.spawnCalls.length, 0, 'must not spawn');
  assert.equal((await lstat(f.entryAbs)).mode & 0o777, 0o644, 'mode untouched on failure');
});

test('start with an external app on disk leaves existing apps and home untouched, still spawns built-in', async (t) => {
  const f = await makeFixture(t, {
    plantExternal: [['home', 'TailRemote DSH.app'], ['system', 'TailRemote.app']],
  });
  const homeBefore = await snapshotTree(f.home);
  const systemBefore = await snapshotTree(f.systemApplications);

  const started = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(started.installed, 'external');
  assert.equal(started.running, true);
  assertSpawnCall(f.spawnCalls[0], f);

  const stopped = await f.screen.action({ action: 'stop', confirm: true }, true);
  assert.equal(stopped.ok, true);
  await waitFor(() => f.spawnCalls[0].exited, 'child exits after stop');

  assert.deepEqual(await snapshotTree(f.home), homeBefore, 'home (incl. existing apps) untouched');
  assert.deepEqual(await snapshotTree(f.systemApplications), systemBefore, 'system apps untouched');
});

test('start/stop lifecycle never creates ~/Applications or writes user data', async (t) => {
  const f = await makeFixture(t);
  await f.screen.action({ action: 'start', confirm: true }, true);
  await f.screen.action({ action: 'stop', confirm: true }, true);
  assert.equal(await exists(f.appsDir), false);
  assert.deepEqual(await readdir(f.home), [], 'fake HOME stays empty');
});

// ---- start 前置失败：sha / codesign / 入口 / 端口，失败绝不 spawn ----

test('start refuses (409, no spawn) on sha, codesign, missing-entry and port failures', async (t) => {
  const variants = [
    ['entry sha tampered', { runtimeBytes: { [ENTRY_REL]: Buffer.alloc(EXEC_BYTES.length, 0x61) } }],
    ['extra runtime file sha tampered', { runtimeBytes: { [INFO_REL]: Buffer.alloc(INFO_BYTES.length, 0x62) } }],
    ['entry missing', { omitRuntime: [ENTRY_REL] }],
    ['runtime manifest missing', { assets: { source: makeAssets().source, runtime: {} } }],
    ['verify throws', { runCfg: { verifyError: true } }],
    ['cdhash wrong', { runCfg: { displayStderr: goodDisplay('f'.repeat(40)) } }],
    ['cdhash uppercase', { runCfg: { displayStderr: goodDisplay(CDHASH.toUpperCase()) } }],
    ['identifier wrong', { runCfg: { displayStderr: `Identifier=com.example.other\nCDHash=${CDHASH}\n` } }],
    ['cdhash missing', { runCfg: { displayStderr: 'Identifier=local.dsh.tailremote\n' } }],
    ['identifier missing', { runCfg: { displayStderr: `CDHash=${CDHASH}\n` } }],
    ['port occupied', { portAvailableValue: false }],
  ];
  for (const [label, opts] of variants) {
    const f = await makeFixture(t, opts);
    if (label === 'entry missing' || label === 'runtime manifest missing') {
      assert.equal((await f.screen.status(true)).canStart, false, label);
    }
    await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
    assert.equal(f.spawnCalls.length, 0, `${label}: must not spawn`);
    assert.equal((await f.screen.status(true)).running, false, label);
  }

  // 入口是符号链接（目标内容正确也拒绝，不 spawn）
  const f = await makeFixture(t);
  const outside = path.join(f.base, 'outside-exec-copy');
  await writeFile(outside, EXEC_BYTES);
  await chmod(outside, 0o644);
  await unlink(f.entryAbs);
  await symlink(outside, f.entryAbs);
  assert.equal((await f.screen.status(true)).canStart, false, 'symlinked entry is not bundled');
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.spawnCalls.length, 0, 'symlinked entry must not spawn');
  assert.equal((await lstat(outside)).mode & 0o777, 0o644, 'outside file untouched');
});

// ---- spawn 阶段失败：409 拒绝；spawn 后结局通过 phase 轮询 ----

test('spawn error event and synchronous spawn throw reject start with 409', async (t) => {
  const variants = [
    ['spawn error event', { marks: [], emitError: true }],
    ['spawn throws synchronously', { marks: [], throwSync: true }],
  ];
  for (const [label, spawnCfg] of variants) {
    const f = await makeFixture(t, { spawnCfg });
    await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
    assert.equal(f.spawnCalls.length, 1, label);
    const st = await pollStatus(f.screen, (s) => !s.running, `${label}: not running after spawn failure`);
    phaseIn(st, [...STOPPED_PHASES, 'error', 'failed'], label);
  }
});

test('post-spawn declined/error/early-exit outcomes are reflected in phase, not running', async (t) => {
  // declined：子进程在用户未同意时退出 -> phase=declined 且不再 running
  {
    const f = await makeFixture(t, { spawnCfg: { marks: ['approval', 'declined'], afterMarks: 'exit0' } });
    const started = await f.screen.action({ action: 'start', confirm: true }, true);
    assert.equal(started.ok, true, 'start returns at spawn; outcome is polled via phase');
    const st = await pollStatus(f.screen, (s) => s.phase === 'declined' && !s.running, 'declined phase settles');
    phaseIn(st, ['declined'], 'declined');
    assert.equal(f.spawnCalls[0].exited, true);
  }
  // error marker 后退出 -> phase=error
  {
    const f = await makeFixture(t, { spawnCfg: { marks: ['approval', 'starting', 'error'], afterMarks: 'exit1' } });
    await f.screen.action({ action: 'start', confirm: true }, true);
    const st = await pollStatus(f.screen, (s) => s.phase === 'error' && !s.running, 'error phase settles');
    phaseIn(st, ['error'], 'error');
  }
  // ready 前退出（exit 1）-> phase=error 且不再 running
  {
    const f = await makeFixture(t, { spawnCfg: { marks: ['approval'], afterMarks: 'exit1' } });
    await f.screen.action({ action: 'start', confirm: true }, true);
    const st = await pollStatus(f.screen, (s) => !s.running, 'early exit settles');
    phaseIn(st, ['error', 'failed', ...STOPPED_PHASES], 'early exit');
  }
});

test('a declined start can be retried successfully with a healthy child script', async (t) => {
  const f = await makeFixture(t, { spawnCfg: { marks: ['approval', 'declined'], afterMarks: 'exit0' } });
  await f.screen.action({ action: 'start', confirm: true }, true);
  await pollStatus(f.screen, (s) => s.phase === 'declined' && !s.running, 'declined settles');
  f.spawnCfg.marks = ['approval', 'starting', 'ready'];
  f.spawnCfg.afterMarks = 'stay';
  const started = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(started.running, true);
  assert.equal(f.spawnCalls.length, 2);
  await waitReady(f.screen);
});

test('start ignores garbage and split stdout lines; only exact single-line markers count', async (t) => {
  const f = await makeFixture(t, {
    spawnCfg: {
      marks: [
        'unrelated noise\n',
        'DSH_SCREEN:unknown\n',
        'DSH_SCREEN:readyx\n',
        'DSH_SCREEN:', // 未完行，与下一块拼成 ready
        ['ready\n'],
        'DSH_SCREEN:ready\n',
      ],
    },
  });
  const started = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(started.running, true);
  const ready = await waitReady(f.screen);
  phaseIn(ready, READY_PHASES, 'garbage-tolerant start');
});

// ---- 重复 / 并发 / stop 语义 ----

test('duplicate start while starting or running is 409; stop then restart works; repeat stop is idempotent', async (t) => {
  // 启动中（已 spawn、标记未到）重复 start
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = await makeFixture(t, { spawnCfg: { gate } });
  const first = f.screen.action({ action: 'start', confirm: true }, true);
  await waitFor(() => f.spawnCalls.length === 1, 'first start reaches spawn');
  assert.equal(f.screen.isBusy(), true);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  release();
  const started = await first;
  assert.equal(started.running, true);
  assert.equal(f.spawnCalls.length, 1, 'duplicate must not spawn again');
  await waitReady(f.screen);
  assert.equal(f.screen.isBusy(), true);

  // 运行中重复
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.spawnCalls.length, 1);

  // stop 成功：关管道、子进程退出、状态回到 stopped 且可再次启动
  const firstCall = f.spawnCalls[0];
  const stopped = await f.screen.action({ action: 'stop', confirm: true }, true);
  assert.equal(stopped.ok, true);
  assert.ok(firstCall.stdinEndCalls > 0 || firstCall.stdinDestroyCalls > 0, 'stop must close the child pipes');
  await waitFor(() => firstCall.exited, 'child exits after stop');
  const settled = await f.screen.status(true);
  assert.equal(settled.running, false);
  assert.equal(f.screen.isBusy(), false);
  phaseIn(settled, STOPPED_PHASES, 'after stop settles');
  assert.equal(settled.canStart, true, 'stopped instance with free port can start again');

  // 重复 stop 幂等：返回 running:false 的状态，不再 spawn
  const again = await f.screen.action({ action: 'stop', confirm: true }, true);
  assert.equal(again.ok, true);
  assert.equal(again.running, false);
  assert.equal(f.spawnCalls.length, 1);

  // 再次 start 成功（新子进程）
  const restarted = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(restarted.running, true);
  assert.equal(f.spawnCalls.length, 2);
  assert.notEqual(f.spawnCalls[1].child, firstCall.child);
  await waitReady(f.screen);
});

test('stop before any start is an idempotent no-op status (no spawn, no commands)', async (t) => {
  const f = await makeFixture(t);
  const res = await f.screen.action({ action: 'stop', confirm: true }, true);
  assert.equal(res.ok, true);
  assert.equal(res.running, false);
  assert.equal(f.spawnCalls.length, 0);
  assert.equal(f.runCalls.length, 0);
});

test('stop during startup (after spawn, before ready) stops the child', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = await makeFixture(t, { spawnCfg: { gate } });
  const started = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(started.running, true, 'start already returned at spawn');
  assert.equal(f.spawnCalls.length, 1);

  const stopP = f.screen.action({ action: 'stop', confirm: true }, true);
  try {
    const stopRes = await stopP;
    assert.equal(stopRes.ok, true);
  } finally {
    release();
  }
  await waitFor(() => f.spawnCalls[0].exited, 'child exits after stop-during-start');
  const st = await f.screen.status(true);
  assert.equal(st.running, false);
  phaseIn(st, STOPPED_PHASES, 'stopped during startup');
});

test('unexpected child exit after ready flips running to false and allows restart', async (t) => {
  const f = await makeFixture(t);
  await f.screen.action({ action: 'start', confirm: true }, true);
  await waitReady(f.screen);
  f.spawnCalls[0].forceExit(1, null);
  const st = await pollStatus(f.screen, (s) => !s.running, 'status reflects unexpected exit');
  phaseIn(st, ['error', 'failed', ...STOPPED_PHASES], 'after unexpected exit');
  const restarted = await f.screen.action({ action: 'start', confirm: true }, true);
  assert.equal(restarted.running, true);
  assert.equal(f.spawnCalls.length, 2);
  await waitReady(f.screen);
});

test('stopping one instance does not touch another instance child', async (t) => {
  const a = await makeFixture(t);
  const b = await makeFixture(t);
  await a.screen.action({ action: 'start', confirm: true }, true);
  await b.screen.action({ action: 'start', confirm: true }, true);

  await a.screen.action({ action: 'stop', confirm: true }, true);
  await waitFor(() => a.spawnCalls[0].exited, 'a child exits');
  const bCall = b.spawnCalls[0];
  assert.equal(bCall.exited, false, 'other instance child must keep running');
  assert.equal(bCall.stdinEndCalls, 0);
  assert.equal(bCall.stdinDestroyCalls, 0);
  assert.equal(bCall.killCalls.length, 0);
  assert.equal((await b.screen.status(true)).running, true);
});

// ---- 权限与请求体：非本机 / 缺字段 / 多字段一律 403（旧检查保留，install/open 已废弃） ----

test('action rejects non-local and malformed bodies with 403 before any command or spawn', async (t) => {
  const f = await makeFixture(t);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, false), 403);
  await expectScreenError(f.screen.action({ action: 'stop', confirm: true }, false), 403);
  assert.equal((await f.screen.status(false)).canStart, false);

  const badBodies = [
    null, undefined, {}, 'start', 42, [],
    { action: 'start' },
    { action: 'start', confirm: false },
    { action: 'start', confirm: 'true' },
    { action: 'start', confirm: 1 },
    { action: 'start', confirm: true, extra: 1 },
    { action: 'stop' },
    { action: 'stop', confirm: true, path: '/Applications/Whatever.app' },
    { action: 'install', confirm: true },
    { action: 'open', confirm: true },
    { action: 'restart', confirm: true },
    { action: 'START', confirm: true },
    { confirm: true },
  ];
  for (const body of badBodies) {
    await expectScreenError(f.screen.action(body, true), 403);
  }
  assert.equal(f.runCalls.length, 0, 'no codesign ran for any rejected action');
  assert.equal(f.spawnCalls.length, 0, 'no spawn ran for any rejected action');
});

test('non-local or malformed stop while running is 403 and leaves the child untouched', async (t) => {
  const f = await makeFixture(t);
  await f.screen.action({ action: 'start', confirm: true }, true);
  await waitReady(f.screen);
  const call = f.spawnCalls[0];

  await expectScreenError(f.screen.action({ action: 'stop', confirm: true }, false), 403);
  await expectScreenError(f.screen.action({ action: 'stop', confirm: true, extra: 1 }, true), 403);
  await expectScreenError(f.screen.action({ action: 'stop' }, true), 403);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, false), 403);

  assert.equal(call.stdinEndCalls, 0);
  assert.equal(call.stdinDestroyCalls, 0);
  assert.equal(call.killCalls.length, 0);
  assert.equal(call.exited, false);
  assert.equal((await f.screen.status(true)).running, true);
});

// ---- dispose：同步停、进行中的 start 被拒、之后不可再启、幂等 ----

test('dispose while spawn is pending rejects the start (409), closes pipes synchronously, blocks restart', async (t) => {
  let releaseSpawn;
  const spawnGate = new Promise((r) => { releaseSpawn = r; });
  const f = await makeFixture(t, { spawnCfg: { spawnGate } });
  const startP = f.screen.action({ action: 'start', confirm: true }, true);
  const startCheck = expectScreenError(startP, 409);
  await waitFor(() => f.spawnCalls.length === 1, 'start reaches spawn (event still pending)');
  const call = f.spawnCalls[0];

  f.screen.dispose(); // 同步调用：关管道必须已同步发生
  assert.ok(
    call.stdinEndCalls > 0 || call.stdinDestroyCalls > 0,
    'dispose() must synchronously close the child pipes',
  );
  releaseSpawn();
  await startCheck;
  await pollStatus(f.screen, (s) => !s.running, 'disposed instance is not running');
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.spawnCalls.length, 1, 'disposed instance must not spawn again');
  assert.doesNotThrow(() => f.screen.dispose(), 'dispose is idempotent');
});

test('dispose immediately after calling start rejects it before spawn', async (t) => {
  const f = await makeFixture(t);
  const startP = f.screen.action({ action: 'start', confirm: true }, true);
  const startCheck = expectScreenError(startP, 409);
  f.screen.dispose(); // 同步执行，此时 start 仍在 status/校验的异步阶段
  await startCheck;
  assert.equal(f.spawnCalls.length, 0, 'disposed-during-checks start must not spawn');
});

test('dispose after ready stops the child synchronously; dispose before start is a no-op', async (t) => {
  const f = await makeFixture(t);
  f.screen.dispose(); // 从未启动：不抛错、不 spawn
  assert.equal(f.spawnCalls.length, 0);
  await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(f.spawnCalls.length, 0);

  const g = await makeFixture(t);
  await g.screen.action({ action: 'start', confirm: true }, true);
  await waitReady(g.screen);
  const call = g.spawnCalls[0];
  g.screen.dispose();
  assert.ok(call.stdinEndCalls > 0 || call.stdinDestroyCalls > 0, 'dispose closes pipes synchronously');
  await waitFor(() => call.exited, 'child exits after dispose');
  assert.equal((await g.screen.status(true)).running, false);
  assert.doesNotThrow(() => g.screen.dispose());
});

// ---- 跨平台：linux/darwin-x64 无内置；win32-x64 有内置入口定义但本夹具无运行时资产 ----

test('unsupported platforms serve the source zip only: start refused (409), no commands, stop is a no-op status', async (t) => {
  for (const [platform, arch] of [['linux', 'arm64'], ['darwin', 'x64']]) {
    const f = await makeFixture(t, { platform, arch });
    const st = await f.screen.status(true);
    assert.equal(st.platform, platform);
    assert.equal(st.supported, false, `${platform}/${arch}`);
    assert.equal(st.installed, null, `${platform}/${arch}`);
    assert.equal(st.hasSource, true);
    assert.equal(st.canStart, false, `${platform}/${arch}`);
    assert.equal(st.running, false);
    const zip = parseZip(await f.screen.source());
    assert.deepEqual([...zip.entries].sort(), Object.keys(SOURCE_FILES).sort(), `${platform}/${arch}: source still served`);
    await expectScreenError(f.screen.action({ action: 'start', confirm: true }, true), 409);
    const stopRes = await f.screen.action({ action: 'stop', confirm: true }, true);
    assert.equal(stopRes.running, false, `${platform}/${arch}: stop no-op`);
    assert.equal(f.runCalls.length, 0, `${platform}/${arch}: no codesign`);
    assert.equal(f.spawnCalls.length, 0, `${platform}/${arch}: no spawn`);
  }

  // win32-x64：supported 为真（有内置入口定义）但夹具未提供该运行时资产 -> canStart 假、源码照常。
  const w = await makeFixture(t, { platform: 'win32', arch: 'x64' });
  const wst = await w.screen.status(true);
  assert.equal(wst.supported, true);
  assert.equal(wst.installed, null);
  assert.equal(wst.hasSource, true);
  assert.equal(wst.canStart, false, 'no win32 runtime assets in this fixture');
  const wzip = parseZip(await w.screen.source());
  assert.deepEqual([...wzip.entries].sort(), Object.keys(SOURCE_FILES).sort());
  await expectScreenError(w.screen.action({ action: 'start', confirm: true }, true), 409);
  assert.equal(w.runCalls.length, 0);
  assert.equal(w.spawnCalls.length, 0);
});

// ---- 路由层（registerRoutes + 真实 screen 实例）：本机写门、owner 门与源码下载 ----

function makeRes() {
  return {
    statusCode: null, headers: null, chunks: [], ended: false, writableEnded: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; return this; },
    end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.ended = true; this.writableEnded = true; },
    json() { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')); },
    body() { return Buffer.concat(this.chunks); },
  };
}

function makeRouteHarness(t, screen) {
  const entries = [];
  const ctx = {
    webServer: {
      register(spec) {
        const entry = { ...spec, disposeCalls: 0 };
        entries.push(entry);
        return () => { entry.disposeCalls += 1; };
      },
    },
  };
  const engine = {
    getState: async () => ({ ok: true }),
    pickDevices: async () => ({ ok: true, devices: [] }),
    invitations: async () => ({ ok: true, invitations: [] }),
    invite: async () => ({ ok: true }),
    screenEntry: async () => ({ ok: true }),
    pairPicked: async () => ({ ok: true, result: {} }),
    pairWithCode: async () => ({ ok: true }),
    setSessionAccess: async () => undefined,
    manageSessions: async () => ({ ok: true }),
    sessionDevices: async () => ({ ok: true }),
    sendDisplay: async () => ({ ok: true }),
    noteRendered: async () => ({ ok: true }),
  };
  const unregister = registerRoutes(ctx, engine, screen);
  t.after(() => unregister());
  const byName = (name) => entries.find((e) => e.path === `${ROOT}/${name}`);
  async function call(name, opts = {}) {
    const entry = byName(name);
    assert.ok(entry, `route ${name} registered`);
    const { method = 'GET', body, headers = {}, socket = { remoteAddress: '127.0.0.1' } } = opts;
    const peer = Object.hasOwn(opts, 'peer') ? opts.peer : OWNER;
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
    const req = Object.assign(Readable.from(payload), {
      method,
      headers: {
        host: '127.0.0.1:3080',
        ...(method === 'POST' ? { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:3080' } : {}),
        ...headers,
      },
      socket,
    });
    const res = makeRes();
    await entry.handler(req, res, peer);
    return res;
  }
  return { entries, byName, call };
}

test('route screen-setup GET reflects locality; POST start/stop only for genuine local same-origin owner', async (t) => {
  const f = await makeFixture(t);
  const h = makeRouteHarness(t, f.screen);
  assert.ok(h.byName('screen-setup'), 'screen-setup route registered');
  assert.ok(h.byName('screen-source'), 'screen-source route registered');

  // GET 本机回环 -> local:true / canStart:true / running:false
  let res = await h.call('screen-setup');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().local, true);
  assert.equal(res.json().canStart, true);
  assert.equal(res.json().running, false);
  assert.equal(res.json().installed, null);
  assert.equal(res.json().hasSource, true);

  // GET 外网 socket 或非回环 host -> local:false / 不可启动
  res = await h.call('screen-setup', { socket: { remoteAddress: '203.0.113.9' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual([res.json().local, res.json().canStart], [false, false]);
  res = await h.call('screen-setup', { headers: { host: 'example.com:3080' } });
  assert.deepEqual([res.json().local, res.json().canStart], [false, false]);

  const startBody = { action: 'start', confirm: true };
  const rejectedPosts = [
    [{ socket: { remoteAddress: '203.0.113.9' } }, 'remote socket with perfect same-origin POST headers'],
    [{ headers: { host: 'example.com:3080', origin: 'http://example.com:3080' } }, 'non-loopback host spoof'],
    [{ headers: { origin: 'http://127.0.0.1:9999' } }, 'origin port mismatch'],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 'cross-site fetch'],
    [{ headers: { 'content-type': 'text/plain' } }, 'non-JSON content type'],
    [{ headers: { 'x-forwarded-for': '203.0.113.9' } }, 'proxy header inject'],
    [{ headers: { origin: undefined } }, 'missing origin'],
  ];
  for (const [opts, label] of rejectedPosts) {
    const r = await h.call('screen-setup', { method: 'POST', body: startBody, ...opts });
    assert.equal(r.json().ok, false, label);
    assert.equal(f.spawnCalls.length, 0, `${label}: nothing spawned`);
    assert.equal(f.runCalls.length, 0, `${label}: no command ran`);
  }

  // 非 owner 本机 POST 也拒绝（路由 peer 门先于 screen 本机门）
  res = await h.call('screen-setup', { method: 'POST', body: startBody, peer: { principal: { kind: 'client' } } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { ok: false, error: 'forbidden' });
  assert.equal(f.spawnCalls.length, 0);

  // 多字段本机 POST -> 403
  res = await h.call('screen-setup', { method: 'POST', body: { action: 'start', confirm: true, extra: 1 } });
  assert.equal(res.statusCode, 403);
  assert.equal(f.spawnCalls.length, 0);

  // 合法本机同源 owner POST start -> 200 running:true；重复 start -> 409
  res = await h.call('screen-setup', { method: 'POST', body: startBody });
  assert.equal(res.statusCode, 200, res.body().toString('utf8'));
  assert.equal(res.json().ok, true);
  assert.equal(res.json().running, true);
  assert.equal(f.spawnCalls.length, 1);
  assertSpawnCall(f.spawnCalls[0], f);

  res = await h.call('screen-setup');
  assert.equal(res.json().running, true, 'GET reflects the running child');

  res = await h.call('screen-setup', { method: 'POST', body: startBody });
  assert.equal(res.statusCode, 409, res.body().toString('utf8'));
  assert.equal(f.spawnCalls.length, 1);

  // 合法 POST stop -> 200；随后 GET 轮询到 running:false 且 phase 回到 stopped/idle
  res = await h.call('screen-setup', { method: 'POST', body: { action: 'stop', confirm: true } });
  assert.equal(res.statusCode, 200, res.body().toString('utf8'));
  assert.equal(res.json().ok, true);
  await waitFor(async () => (await h.call('screen-setup')).json().running === false, 'route stop settles to not running');
  res = await h.call('screen-setup');
  phaseIn(res.json(), STOPPED_PHASES, 'route stopped');
});

test('route screen-source download is owner-only zip from the whitelist; cross-site/non-owner/wrong-method/tampered fail closed', async (t) => {
  const f = await makeFixture(t);
  const h = makeRouteHarness(t, f.screen);

  for (const fetchSite of ['same-origin', 'none', undefined]) {
    const headers = fetchSite === undefined ? {} : { 'sec-fetch-site': fetchSite };
    const res = await h.call('screen-source', { headers });
    assert.equal(res.statusCode, 200, String(fetchSite));
    assert.equal(res.headers['Content-Type'], 'application/zip');
    assert.equal(res.headers['Content-Length'], res.body().length);
    assert.equal(res.headers['Cache-Control'], 'private, no-store');
    assert.equal(res.headers['Content-Disposition'], 'attachment; filename="TailRemote-source.zip"');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    const zip = parseZip(res.body());
    assert.deepEqual([...zip.entries].sort(), Object.keys(SOURCE_FILES).sort());
    for (const [rel, bytes] of Object.entries(SOURCE_FILES)) {
      assert.equal(Buffer.compare(zip.byName.get(rel), bytes), 0, rel);
    }
  }

  // 跨站 fetch 拒绝，不泄漏字节
  let res = await h.call('screen-source', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error, 'forbidden');
  assert.equal(res.body().toString('utf8').includes('synthetic source readme'), false);

  res = await h.call('screen-source', { headers: { 'sec-fetch-site': 'same-site' } });
  assert.equal(res.statusCode, 403);

  // 非 owner（匿名/客户端）拒绝
  for (const peer of [undefined, null, {}, { principal: { kind: 'client' } }, { principal: { kind: 'anonymous' } }]) {
    const r = await h.call('screen-source', { peer, headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(r.statusCode, 403, JSON.stringify(peer));
    assert.equal(r.body().toString('utf8').includes('synthetic source readme'), false);
  }

  // 非 GET 拒绝
  res = await h.call('screen-source', { method: 'POST', body: {} });
  assert.equal(res.statusCode, 405);
  assert.deepEqual(res.json(), { ok: false, error: 'method_not_allowed' });

  // 源码被篡改（同尺寸）-> 404 且不泄漏
  const tampered = await makeFixture(t, { sourceBytes: { 'README.md': Buffer.alloc(README_BYTES.length, 0x57) } });
  const th = makeRouteHarness(t, tampered.screen);
  res = await th.call('screen-source', { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error, '屏幕源码缺失或校验失败。');
  assert.equal(res.body().toString('utf8').includes('synthetic source readme'), false);
});
