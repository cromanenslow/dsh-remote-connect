import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { registerRoutes } from '../index.js';

// 纯合成请求：Readable 假请求 + engine spy，不联网、不模拟 DOM、不读真实配置/凭据。
const ROOT = '/api/plugins/dsh-cross-sync';
const OWNER = { principal: { kind: 'owner' } };
const PUBLIC_SOCKET = { remoteAddress: '203.0.113.9' };

function makeEngine() {
  const calls = [];
  const spy = (name, impl) => async (...args) => { calls.push({ name, args }); return impl(...args); };
  return {
    calls,
    count: (name) => calls.filter((c) => c.name === name).length,
    last: (name) => calls.filter((c) => c.name === name).at(-1),
    getState: spy('getState', (opts) => ({ ok: true, opts })),
    pickDevices: spy('pickDevices', () => ({ ok: true, devices: [{ id: 'dp_1', name: 'synthetic' }] })),
    invitations: spy('invitations', () => ({ ok: true, invitations: [{ id: 'inv-existing' }] })),
    invite: spy('invite', (body) => ({ ok: true, id: 'inv-new', echo: body })),
    screenEntry: spy('screenEntry', (body, opts) => ({ ok: true, url: 'https://synthetic.invalid/', echo: body, opts })),
    pairPicked: spy('pairPicked', (input) => input.code === 'BADBADBA'
      ? { ok: false, error: 'pick rejected', statusCode: 400 }
      : { ok: true, result: { picked: input } }),
    setSessionAccess: spy('setSessionAccess', () => undefined),
    manageSessions: spy('manageSessions', (body) => ({ ok: true, managed: body })),
  };
}

function makeRes() {
  return {
    statusCode: null, headers: null, chunks: [], ended: false, destroyed: false, writableEnded: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; return this; },
    end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.ended = true; this.writableEnded = true; },
    json() { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')); },
  };
}

function setup(t) {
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
  const engine = makeEngine();
  const unregister = registerRoutes(ctx, engine);
  t.after(() => unregister());
  const byName = (name) => entries.find((e) => e.path === `${ROOT}/${name}`);
  async function call(name, opts = {}) {
    const entry = byName(name);
    assert.ok(entry, `route ${name} registered`);
    const { method = 'GET', body, headers = {}, socket = PUBLIC_SOCKET } = opts;
    const peer = Object.hasOwn(opts, 'peer') ? opts.peer : OWNER;
    const payload = body === undefined ? []
      : [Buffer.from(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body))];
    const req = Object.assign(Readable.from(payload), {
      method,
      headers: {
        host: 'synthetic.invalid:3080',
        ...(method === 'POST' ? { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' } : {}),
        ...headers,
      },
      socket,
    });
    const res = makeRes();
    await entry.handler(req, res, peer);
    return res;
  }
  return { entries, engine, unregister, byName, call };
}

test('registers each scoped owner route once (invitations covers GET+POST), cleanup disposes once', async (t) => {
  const { entries, unregister, byName } = setup(t);
  for (const name of ['devices', 'invitations', 'screen-entry', 'pairing', 'session-access', 'manage-sessions']) {
    assert.equal(entries.filter((e) => e.path === `${ROOT}/${name}`).length, 1, name);
    assert.equal(byName(name).kind, 'exact', name);
    assert.equal(byName(name).auth, 'required', name);
    assert.equal(typeof byName(name).handler, 'function', name);
  }
  unregister();
  assert.ok(entries.every((e) => e.disposeCalls === 1), 'every dispose called once');
  unregister();
  assert.ok(entries.every((e) => e.disposeCalls === 1), 'second cleanup is a no-op');
});

test('invitations same path: GET reads without writing, POST invites with the JSON body', async (t) => {
  const s = setup(t);
  const getRes = await s.call('invitations');
  assert.equal(getRes.statusCode, 200);
  assert.match(getRes.headers['content-type'], /^application\/json/);
  assert.deepEqual(getRes.json(), { ok: true, invitations: [{ id: 'inv-existing' }] });
  assert.equal(s.engine.count('invitations'), 1);
  assert.equal(s.engine.count('invite'), 0);

  const body = { action: 'create' };
  const postRes = await s.call('invitations', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': undefined },
  });
  assert.equal(postRes.statusCode, 200);
  assert.deepEqual(postRes.json().echo, body);
  assert.deepEqual(s.engine.last('invite').args, [body]);
  assert.equal(s.engine.count('invitations'), 1, 'POST does not also read invitations()');
});

test('devices GET returns picker devices', async (t) => {
  const s = setup(t);
  const res = await s.call('devices');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, devices: [{ id: 'dp_1', name: 'synthetic' }] });
  assert.equal(s.engine.count('pickDevices'), 1);
});

test('screen-entry passes local:true only for loopback host and loopback socket together', async (t) => {
  const s = setup(t);
  const body = { peerId: 'peer-1', deviceId: 'device-1' };
  const cases = [
    [{ host: '127.0.0.1:3080' }, '127.0.0.1', true],
    [{ host: '127.0.0.1' }, '::ffff:127.0.0.1', true],
    [{ host: '127.0.0.1:3080' }, '203.0.113.9', false],
    [{ host: 'synthetic.invalid:3080' }, '127.0.0.1', false],
    [{ host: '127.0.0.1:3080' }, undefined, false],
  ];
  for (const [headers, remoteAddress, local] of cases) {
    const res = await s.call('screen-entry', { method: 'POST', body, headers, socket: { remoteAddress } });
    assert.equal(res.statusCode, 200, JSON.stringify({ headers, remoteAddress }));
    assert.deepEqual(s.engine.last('screenEntry').args, [body, { local }], JSON.stringify({ headers, remoteAddress }));
    assert.deepEqual(res.json().opts, { local });
  }
});

test('inline viewer detection requires a same-origin local owner and the exact loopback origin', async t => {
  const s=setup(t);
  for(const [host,origin,forwarded,expected] of [
    ['127.0.0.1:3080','http://127.0.0.1:3080',false,true],
    ['127.0.0.1:3090','http://127.0.0.1:3090',false,false],
    ['127.0.0.1:3080','https://remote.example',false,false],
    ['127.0.0.1:3080','http://127.0.0.1:3080',true,false],
  ]) {
    const res=await s.call('screen-entry',{method:'POST',body:{peerId:'p',deviceId:'d'},
      headers:{host,origin,...(forwarded && {'x-forwarded-for':'100.70.1.1'})},socket:{remoteAddress:'127.0.0.1'}});
    assert.equal(res.statusCode,200);
    assert.equal(res.json().opts.inline===true,expected);
    assert.equal(res.json().opts.local,!forwarded);
  }
});

test('pairing pick forwards only id and code (action stripped at the route)', async (t) => {
  const s = setup(t);
  const res = await s.call('pairing', { method: 'POST', body: { action: 'pick', id: 'dp_1', code: 'ABCDEFGH' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  assert.deepEqual(res.json().result.result.picked, { id: 'dp_1', code: 'ABCDEFGH' });
  assert.deepEqual(s.engine.last('pairPicked').args, [{ id: 'dp_1', code: 'ABCDEFGH' }]);
  assert.deepEqual(Object.keys(s.engine.last('pairPicked').args[0]).sort(), ['code', 'id']);

  const stateCalls = s.engine.count('getState');
  const bad = await s.call('pairing', { method: 'POST', body: { action: 'pick', id: 'dp_1', code: 'BADBADBA' } });
  assert.equal(bad.statusCode, 200);
  assert.deepEqual(bad.json(), { ok: false, error: 'pick rejected', statusCode: 400 });
  assert.equal(s.engine.count('getState'), stateCalls, 'failed pick is returned without a state refresh');
});

test('session-access POST applies the body then returns fresh state', async (t) => {
  const s = setup(t);
  const body = { sessionId: 'session-1', access: 'hidden' };
  const res = await s.call('session-access', { method: 'POST', body });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  assert.deepEqual(res.json().state.opts, { trackModels: false });
  assert.deepEqual(s.engine.last('setSessionAccess').args, [body]);
  assert.deepEqual(s.engine.last('getState').args, [{ trackModels: false }]);
});

test('manage-sessions POST forwards the body and returns the engine result', async (t) => {
  const s = setup(t);
  const body = { action: 'archive', sessionId: 'session-1' };
  const res = await s.call('manage-sessions', { method: 'POST', body });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, managed: body });
  assert.deepEqual(s.engine.last('manageSessions').args, [body]);
});

test('anonymous and non-owner peers are forbidden before any engine call', async (t) => {
  const s = setup(t);
  const peers = [undefined, null, {}, { principal: {} }, { principal: { kind: 'client' } }, { principal: { kind: 'anonymous' } }];
  const targets = [
    ['devices', {}],
    ['invitations', { method: 'POST', body: { action: 'create' } }],
    ['manage-sessions', { method: 'POST', body: { action: 'archive' } }],
  ];
  for (const peer of peers) {
    for (const [name, opts] of targets) {
      const res = await s.call(name, { ...opts, peer });
      assert.equal(res.statusCode, 403, `${name} peer=${JSON.stringify(peer)}`);
      assert.deepEqual(res.json(), { ok: false, error: 'forbidden' });
    }
  }
  assert.equal(s.engine.calls.length, 0);
});

test('cross-site and non-JSON POSTs are rejected before engine calls', async (t) => {
  const s = setup(t);
  const headerCases = [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { 'content-type': 'text/plain' },
    { 'content-type': undefined },
  ];
  for (const headers of headerCases) {
    for (const [name, body] of [['invitations', { action: 'create' }], ['manage-sessions', { action: 'archive' }]]) {
      const res = await s.call(name, { method: 'POST', body, headers });
      assert.equal(res.statusCode, 403, `${name} ${JSON.stringify(headers)}`);
      assert.deepEqual(res.json(), { ok: false, error: 'same_origin_json_required' });
    }
  }
  assert.equal(s.engine.calls.length, 0);
});

test('wrong methods are 405 and GETs never invoke writer engine methods', async (t) => {
  const s = setup(t);
  const wrong = [
    ['devices', 'POST'], ['screen-entry', 'GET'], ['pairing', 'GET'],
    ['session-access', 'GET'], ['manage-sessions', 'GET'],
    ['invitations', 'PUT'], ['invitations', 'DELETE'],
  ];
  for (const [name, method] of wrong) {
    const res = await s.call(name, { method, body: method === 'POST' ? {} : undefined });
    assert.equal(res.statusCode, 405, `${name} ${method}`);
    assert.deepEqual(res.json(), { ok: false, error: 'method_not_allowed' });
  }
  assert.equal(s.engine.calls.length, 0);

  await s.call('devices');
  await s.call('invitations');
  assert.equal(s.engine.count('pickDevices'), 1);
  assert.equal(s.engine.count('invitations'), 1);
  for (const writer of ['invite', 'screenEntry', 'pairPicked', 'setSessionAccess', 'manageSessions']) {
    assert.equal(s.engine.count(writer), 0, writer);
  }
});

test('oversized JSON body is 413 before any engine call', async (t) => {
  const s = setup(t);
  const big = Buffer.alloc(256 * 1024 + 1, 0x61);
  const res = await s.call('invitations', { method: 'POST', body: big });
  assert.equal(res.statusCode, 413);
  assert.equal(res.json().ok, false);
  assert.match(res.json().error, /limit/i);
  assert.equal(s.engine.count('invite'), 0);
  assert.equal(s.engine.calls.length, 0);
});
