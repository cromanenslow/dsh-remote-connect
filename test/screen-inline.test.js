import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { supportsInline } from '../lib/screen-inline.js';

// 纯假请求：不连网、不读真实配置、不启动服务。所有正/负结论只来自注入的假 https.request。
const SELF_DNS = 'laptop.tail12345.ts.net';
const PEER_DNS = 'phone.tail12345.ts.net';
const SELF_IP = '100.65.0.1';
const PEER_IP = '100.65.0.2';
const URL_OK = `https://${PEER_DNS}:7443/`;

const peerRow = (overrides = {}) => ({ ip: PEER_IP, dnsName: PEER_DNS, nodeId: 'nPeer123', ...overrides });
const statusOf = (overrides = {}) => ({
  connected: true,
  source: 'cli',
  selfIp: SELF_IP,
  selfDnsName: SELF_DNS,
  selfNodeId: 'nSelf1',
  onlinePeers: [peerRow()],
  ...overrides,
});
const inputOf = (overrides = {}) => ({ url: URL_OK, status: statusOf(), ...overrides });

function fakeResponse(statusCode, headers = {}) {
  const res = new EventEmitter();
  res.statusCode = statusCode;
  res.headers = headers;
  res.destroyed = false;
  res.destroy = () => { res.destroyed = true; };
  return res;
}

// 记录每次调用的 options 与假 req；handler(options, callback, req) 决定如何应答。
function fakeRequest(handler) {
  const calls = [];
  const reqs = [];
  const request = (options, callback) => {
    calls.push(options);
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroyCalls = 0;
    req.destroy = () => { req.destroyed = true; req.destroyCalls += 1; };
    req.abort = () => { req.destroyed = true; };
    req.ended = false;
    req.end = () => { req.ended = true; handler?.(options, callback, req); };
    reqs.push(req);
    return req;
  };
  request.calls = calls;
  request.reqs = reqs;
  return request;
}
const respondWith = (statusCode, headers) => (_options, callback, req) => {
  req.response = fakeResponse(statusCode, headers);
  callback(req.response);
};
// 拒绝类用例断言绝不发起请求：假请求被调用即测试失败信号（calls 长度由用例检查）。
async function assertRefusedBeforeRequest(input, note) {
  const request = fakeRequest(respondWith(204, { 'x-dsh-screen': 'inline-v1' }));
  assert.equal(await supportsInline(input, request), false, note);
  assert.equal(request.calls.length, 0, `${note}: 不应调用 https.request`);
}

test('确切 204 + x-dsh-screen: inline-v1 为 true，且请求形状符合直连探针约束', async () => {
  const request = fakeRequest(respondWith(204, { 'x-dsh-screen': 'inline-v1' }));
  assert.equal(await supportsInline(inputOf(), request), true);
  assert.equal(request.calls.length, 1);
  const [options] = request.calls;
  assert.equal(options.method, 'HEAD');
  assert.equal(options.path, '/dsh-view');
  // 只连 status 中唯一匹配的私网 IPv4 字面量，不用域名做连接目标（不走 DNS）。
  assert.equal(options.hostname, PEER_IP);
  assert.equal(options.host, PEER_IP);
  assert.equal(options.port, 7443);
  assert.equal(options.protocol, 'https:');
  // TLS SNI 与 Host 使用精确 MagicDNS，证书校验不跳过。
  assert.equal(options.servername, PEER_DNS);
  assert.equal(options.headers.host, `${PEER_DNS}:7443`);
  assert.equal(options.rejectUnauthorized, true);
  assert.ok(options.timeout > 0 && options.timeout <= 3000, `timeout=${options.timeout}`);
  // 不携带任何凭据、不设 auth、不跟随重定向语义（只发一次 HEAD 即判定）。
  assert.equal(options.auth, undefined);
  assert.equal(options.username, undefined);
  assert.equal(options.password, undefined);
  assert.equal(options.headers.authorization, undefined);
  assert.equal(options.headers.cookie, undefined);
  assert.equal(options.headers.Authorization, undefined);
  assert.equal(options.headers.Cookie, undefined);
  assert.equal('signal' in options, false);
  const req = request.reqs[0];
  assert.equal(req.ended, true);
  // 结论返回前已释放套接字（销毁请求/响应）。
  assert.ok(req.destroyed || req.response.destroyed);
});

test('响应头名大小写不敏感、信号透传，且大写/尾点对端 DNS 规范化后仍精确匹配', async () => {
  const controller = new AbortController();
  const request = fakeRequest(respondWith(204, { 'X-DSH-Screen': 'inline-v1' }));
  const status = statusOf({ onlinePeers: [peerRow({ dnsName: 'PHONE.TAIL12345.TS.NET.' })] });
  assert.equal(await supportsInline({ url: URL_OK, status, signal: controller.signal }, request), true);
  assert.equal(request.calls[0].servername, PEER_DNS);
  assert.equal(request.calls[0].headers.host, `${PEER_DNS}:7443`);
  assert.equal(request.calls[0].signal, controller.signal);
});

test('非确切响应一律 false：状态码、头缺失、值错误/大小写/空白/数组都不算证明', async () => {
  const cases = [
    [200, { 'x-dsh-screen': 'inline-v1' }],
    [301, { 'x-dsh-screen': 'inline-v1' }],
    [404, { 'x-dsh-screen': 'inline-v1' }],
    [204, {}],
    [204, { 'x-dsh-screen': 'inline-v2' }],
    [204, { 'x-dsh-screen': 'INLINE-V1' }],
    [204, { 'x-dsh-screen': 'inline-v1 ' }],
    [204, { 'x-dsh-screen': ' inline-v1' }],
    [204, { 'x-dsh-screen': ['inline-v1'] }],
    [204, { 'x-dsh-screen': 'inline-v1, inline-v1' }],
    [undefined, { 'x-dsh-screen': 'inline-v1' }],
  ];
  for (const [code, headers] of cases) {
    const request = fakeRequest(respondWith(code, headers));
    assert.equal(await supportsInline(inputOf(), request), false, `code=${code} headers=${JSON.stringify(headers)}`);
    assert.equal(request.calls.length, 1);
    assert.ok(request.reqs[0].destroyed, `code=${code} 应释放套接字`);
  }
});

test('URL 严格校验：协议/端口/路径/查询/片段/凭证/主机形式不合格时不发请求', async () => {
  const badUrls = [
    `http://${PEER_DNS}:7443/`,
    `https://${PEER_DNS}/`,
    `https://${PEER_DNS}:443/`,
    `https://${PEER_DNS}:18443/`,
    `https://${PEER_DNS}:7443/dsh-view`,
    `https://${PEER_DNS}:7443/foo`,
    `https://${PEER_DNS}:7443/?probe=1`,
    `https://${PEER_DNS}:7443/#frag`,
    `https://user:${'pass'}@${PEER_DNS}:7443/`,
    `https://user@${PEER_DNS}:7443/`,
    `https://${PEER_DNS}@evil.example:7443/`,
    'https://example.com:7443/',
    'https://phone.tail12345.example.com:7443/',
    `https://a.b.tail12345.ts.net:7443/`,
    `https://${PEER_IP}:7443/`,
    `https://-bad.tail12345.ts.net:7443/`,
    `https://bad_.tail12345.ts.net:7443/`,
    'not a url',
    '',
    ` https://${PEER_DNS}:7443/`,
    `https://${PEER_DNS}:7443/ `,
    `https:\\\\${PEER_DNS}:7443/`,
  ];
  for (const url of badUrls) {
    await assertRefusedBeforeRequest(inputOf({ url }), `url=${JSON.stringify(url)}`);
  }
  for (const url of [undefined, null, 42, {}, [URL_OK]]) {
    await assertRefusedBeforeRequest(inputOf({ url }), `url 类型 ${String(url)}`);
  }
});

test('status 校验：非 CLI/未连接/本机身份或地址不合格时不发请求', async () => {
  const badStatuses = [
    undefined,
    null,
    'cli',
    [],
    statusOf({ connected: false }),
    statusOf({ connected: 'true' }),
    statusOf({ source: 'interface' }),
    statusOf({ source: undefined }),
    statusOf({ selfIp: '192.168.1.5' }),
    statusOf({ selfIp: '100.63.0.1' }),
    statusOf({ selfIp: '100.128.0.1' }),
    statusOf({ selfIp: '8.8.8.8' }),
    statusOf({ selfIp: null }),
    statusOf({ selfDnsName: 'laptop.local' }),
    statusOf({ selfDnsName: 'a.b.tail12345.ts.net' }),
    statusOf({ selfDnsName: null }),
    statusOf({ selfNodeId: 'bad id!' }),
    statusOf({ selfNodeId: null }),
    (() => { const s = statusOf(); delete s.selfNodeId; return s; })(),
    statusOf({ onlinePeers: undefined }),
    statusOf({ onlinePeers: null }),
    statusOf({ onlinePeers: 'phone' }),
    statusOf({ onlinePeers: [] }),
  ];
  for (const [index, status] of badStatuses.entries()) {
    await assertRefusedBeforeRequest(inputOf({ status }), `status[${index}]=${JSON.stringify(status)}`);
  }
});

test('对端精确身份：唯一匹配、同尾网、非本机、CGNAT IP 与合法 nodeId 缺一不可', async () => {
  const badPeers = [
    [peerRow({ dnsName: 'phone.other999.ts.net' })],
    [peerRow({ ip: '192.168.1.5' })],
    [peerRow({ ip: '100.63.0.2' })],
    [peerRow({ ip: '100.128.0.2' })],
    [peerRow({ ip: '0177.0.0.1' })],
    [{ dnsName: PEER_DNS, nodeId: 'nPeer123' }],
    [{ ip: PEER_IP, nodeId: 'nPeer123' }],
    [{ ip: PEER_IP, dnsName: PEER_DNS }],
    [peerRow({ nodeId: 'bad id!' })],
    [peerRow({ nodeId: '' })],
    [peerRow({ dnsName: SELF_DNS, ip: '100.65.0.9', nodeId: 'nOther9' })],
    [peerRow({ ip: SELF_IP })],
    [peerRow({ nodeId: 'nSelf1' })],
    [null],
    ['phone.tail12345.ts.net'],
  ];
  for (const [index, onlinePeers] of badPeers.entries()) {
    await assertRefusedBeforeRequest(
      inputOf({ status: statusOf({ onlinePeers }) }), `peers[${index}]=${JSON.stringify(onlinePeers)}`);
  }
  // URL 域名与本机不在同一尾网：对端行与 URL 精确相等但后缀异于本机时拒绝。
  await assertRefusedBeforeRequest(
    { url: 'https://phone.other999.ts.net:7443/', status: statusOf({ onlinePeers: [peerRow({ dnsName: 'phone.other999.ts.net' })] }) },
    'cross-net url');
  // URL 是本机自身域名：拒绝指向自己。
  await assertRefusedBeforeRequest(
    { url: `https://${SELF_DNS}:7443/`, status: statusOf({ onlinePeers: [peerRow({ dnsName: SELF_DNS, ip: '100.65.0.9', nodeId: 'nOther9' })] }) },
    'self url');
});

test('歧义对端一律拒绝：重复 DNS、IP 或 nodeId 任一共享都不发请求', async () => {
  const ambiguous = [
    [peerRow(), peerRow({ name: 'clone' })],
    [peerRow(), peerRow({ ip: '100.65.0.9' })],
    [peerRow(), peerRow({ dnsName: 'other.tail12345.ts.net', ip: '100.65.0.9', nodeId: 'nPeer123' })],
    [peerRow(), peerRow({ dnsName: 'other.tail12345.ts.net', ip: PEER_IP, nodeId: 'nOther9' })],
    [peerRow(), peerRow({ dnsName: 'PHONE.TAIL12345.TS.NET.', ip: '100.65.0.9', nodeId: 'nOther9' })],
  ];
  for (const [index, onlinePeers] of ambiguous.entries()) {
    await assertRefusedBeforeRequest(
      inputOf({ status: statusOf({ onlinePeers }) }), `ambiguous[${index}]`);
  }
});

test('入参与 request 形状不合格时返回 false 且不抛', async () => {
  const request = fakeRequest(respondWith(204, { 'x-dsh-screen': 'inline-v1' }));
  assert.equal(await supportsInline(undefined, request), false);
  assert.equal(await supportsInline(null, request), false);
  assert.equal(await supportsInline([], request), false);
  assert.equal(await supportsInline('x', request), false);
  assert.equal(await supportsInline({}, request), false);
  assert.equal(await supportsInline(inputOf(), null), false);
  assert.equal(await supportsInline(inputOf(), 'https.request'), false);
  assert.equal(request.calls.length, 0);
});

test('已取消信号不发请求；飞行中取消返回 false 并销毁请求', async () => {
  const pre = new AbortController();
  pre.abort();
  await assertRefusedBeforeRequest({ ...inputOf(), signal: pre.signal }, 'pre-aborted');

  const controller = new AbortController();
  const request = fakeRequest(() => { /* 永不响应 */ });
  const pending = supportsInline({ ...inputOf(), signal: controller.signal }, request);
  assert.equal(request.calls.length, 1);
  controller.abort();
  assert.equal(await pending, false);
  assert.equal(request.reqs[0].destroyed, true);
});

test('请求错误、套接字超时事件与同步异常都返回 false 并释放，不抛', async () => {
  const onError = fakeRequest((_options, _cb, req) => {
    queueMicrotask(() => req.emit('error', new Error('boom')));
  });
  assert.equal(await supportsInline(inputOf(), onError), false);
  assert.equal(onError.reqs[0].destroyed, true);

  const onTimeout = fakeRequest((_options, _cb, req) => {
    queueMicrotask(() => req.emit('timeout'));
  });
  assert.equal(await supportsInline(inputOf(), onTimeout), false);
  assert.equal(onTimeout.reqs[0].destroyed, true);

  const throwing = () => { throw new Error('sync boom'); };
  assert.equal(await supportsInline(inputOf(), throwing), false);

  const endThrows = fakeRequest(() => {});
  const original = endThrows;
  const endThrowingRequest = (options, callback) => {
    const req = original(options, callback);
    req.end = () => { throw new Error('end boom'); };
    return req;
  };
  assert.equal(await supportsInline(inputOf(), endThrowingRequest), false);
});

test('绝对截止：无响应时 3 秒内返回 false 并释放套接字', async () => {
  const request = fakeRequest(() => { /* 永不响应 */ });
  const started = Date.now();
  assert.equal(await supportsInline(inputOf(), request), false);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 2900 && elapsed < 4000, `elapsed=${elapsed}ms`);
  assert.equal(request.reqs[0].destroyed, true);
});

test('无 destroy 的 plain 响应对象也不会抛，结论只看状态码与头', async () => {
  const request = fakeRequest((_options, callback) => {
    callback({ statusCode: 204, headers: { 'x-dsh-screen': 'inline-v1' } });
  });
  assert.equal(await supportsInline(inputOf(), request), true);
  assert.equal(request.reqs[0].destroyed, true);
});
