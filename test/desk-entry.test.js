import assert from 'node:assert/strict';
import test from 'node:test';
import { deskEntry } from '../lib/desk-entry.js';

// 纯合成：只用真实 Response 与假 fetcher，不连网、不读配置、不触屏幕。
const HOSTS_URL = 'http://127.0.0.1:17443/hosts';
const SELF_URL = 'https://laptop.tail12345.ts.net:7443/';
const PHONE_URL = 'https://phone.tail12345.ts.net:7443/';
const PAD_URL = 'https://pad.tail12345.ts.net:7443/';
const WATCH_URL = 'https://watch.tail12345.ts.net:7443/';
const validHosts = () => [
  { local: false, url: PHONE_URL },
  { local: true, url: SELF_URL },
  { local: false, url: PAD_URL },
  { local: false, url: WATCH_URL },
];
const jsonResponse = (body, status = 200) => new Response(
  typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { 'content-type': 'application/json' } },
);
function recordingFetcher(respond) {
  const calls = [];
  const fetcher = async (...args) => { calls.push(args); return typeof respond === 'function' ? respond(...args) : respond; };
  return { calls, fetcher };
}
const mutated = (fn) => { const hosts = validHosts(); fn(hosts); return hosts; };

test('非本机按数组行序映射到 17444-17447，且只发固定 GET、无重定向跟随与凭据', async () => {
  for (const [url, expected] of [[PHONE_URL, 'http://127.0.0.1:17444/'], [PAD_URL, 'http://127.0.0.1:17446/'], [WATCH_URL, 'http://127.0.0.1:17447/']]) {
    const { calls, fetcher } = recordingFetcher(() => jsonResponse(validHosts()));
    assert.equal(await deskEntry({ url, selfUrl: SELF_URL, self: false, fetcher }), expected);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], HOSTS_URL);
    const options = calls[0][1];
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
  }
  const { fetcher } = recordingFetcher(() => jsonResponse(validHosts()));
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, fetcher }), 'http://127.0.0.1:17446/');
});

test('self=true 且 url===selfUrl 才回 17443，并仍校验 hosts；其余自机情形返回 null', async () => {
  const ok = recordingFetcher(() => jsonResponse(validHosts()));
  assert.equal(await deskEntry({ url: SELF_URL, selfUrl: SELF_URL, self: true, fetcher: ok.fetcher }), 'http://127.0.0.1:17443/');
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0][0], HOSTS_URL);

  const badHosts = recordingFetcher(() => jsonResponse(mutated((h) => { h[1].local = false; })));
  assert.equal(await deskEntry({ url: SELF_URL, selfUrl: SELF_URL, self: true, fetcher: badHosts.fetcher }), null);

  for (const self of [false, undefined]) {
    const rec = recordingFetcher(() => jsonResponse(validHosts()));
    assert.equal(await deskEntry({ url: SELF_URL, selfUrl: SELF_URL, self, fetcher: rec.fetcher }), null);
  }
  const mismatch = recordingFetcher(() => jsonResponse(validHosts()));
  assert.equal(await deskEntry({ url: PHONE_URL, selfUrl: SELF_URL, self: true, fetcher: mismatch.fetcher }), null);
  assert.equal(mismatch.calls.length, 0);
});

test('输入 url/selfUrl 不可信、跨网或 fetcher 不可用时不发请求并返回 null', async () => {
  const badUrls = [null, 42, '', 'not a url', 'http://phone.tail12345.ts.net:7443/',
    'https://phone.tail12345.ts.net/', 'https://phone.tail12345.ts.net:443/',
    'https://phone.tail12345.ts.net:7443/check', 'https://phone.tail12345.ts.net:7443/?x=1',
    'https://phone.tail12345.ts.net:7443/#frag', 'https://user@phone.tail12345.ts.net:7443/',
    'https://PHONE.tail12345.ts.net:7443/', 'https://phone.tail12345.ts.net.:7443/',
    'https://a.phone.tail12345.ts.net:7443/', 'https://phone.other999.ts.net:7443/',
    'https://phone.tail12345.ts.net:7443', 'https://phone.tail12345.ts.net:7443//'];
  for (const url of badUrls) {
    const rec = recordingFetcher(() => jsonResponse(validHosts()));
    assert.equal(await deskEntry({ url, selfUrl: SELF_URL, self: false, fetcher: rec.fetcher }), null, String(url));
    assert.equal(rec.calls.length, 0, String(url));
  }
  const badSelfUrls = [null, '', 'http://laptop.tail12345.ts.net:7443/', 'https://laptop.other999.ts.net:7443/', 'https://laptop.tail12345.ts.net:7443/check'];
  for (const selfUrl of badSelfUrls) {
    const rec = recordingFetcher(() => jsonResponse(validHosts()));
    assert.equal(await deskEntry({ url: PHONE_URL, selfUrl, self: false, fetcher: rec.fetcher }), null, String(selfUrl));
    assert.equal(rec.calls.length, 0, String(selfUrl));
  }
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: null }), null);
  assert.equal(await deskEntry(), null);
});

test('hosts 结构、唯一 local、重复/同名、错网/跨网、不可信与未命中一律 null', async () => {
  const cases = [
    ['非数组', { hosts: validHosts() }],
    ['三项', validHosts().slice(0, 3)],
    ['五项', [...validHosts(), { local: false, url: null }]],
    ['无 local', mutated((h) => { h[1].local = false; })],
    ['两个 local', mutated((h) => { h[0].local = true; })],
    ['local url 不是 selfUrl', mutated((h) => { h[1].url = PHONE_URL; })],
    ['local url 为 null', mutated((h) => { h[1].url = null; })],
    ['重复 url', mutated((h) => { h[3].url = PHONE_URL; })],
    ['同名跨网', mutated((h) => { h[3].url = 'https://phone.other999.ts.net:7443/'; })],
    ['跨网行', mutated((h) => { h[3].url = 'https://watch.other999.ts.net:7443/'; })],
    ['http 行', mutated((h) => { h[3].url = 'http://watch.tail12345.ts.net:7443/'; })],
    ['缺端口行', mutated((h) => { h[3].url = 'https://watch.tail12345.ts.net/'; })],
    ['错端口行', mutated((h) => { h[3].url = 'https://watch.tail12345.ts.net:443/'; })],
    ['带路径行', mutated((h) => { h[3].url = 'https://watch.tail12345.ts.net:7443/check'; })],
    ['带凭据行', mutated((h) => { h[3].url = 'https://user@watch.tail12345.ts.net:7443/'; })],
    ['大写行', mutated((h) => { h[3].url = 'https://WATCH.tail12345.ts.net:7443/'; })],
    ['多键行', mutated((h) => { h[3].name = 'watch'; })],
    ['缺 url 键', mutated((h) => { delete h[3].url; })],
    ['local 非布尔', mutated((h) => { h[3].local = 'false'; })],
    ['空行', mutated((h) => { h[3] = null; })],
    ['数组行', mutated((h) => { h[3] = []; })],
  ];
  for (const [name, hosts] of cases) {
    const rec = recordingFetcher(() => jsonResponse(hosts));
    assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: rec.fetcher }), null, name);
    assert.equal(rec.calls.length, 1, name);
    assert.equal(rec.calls[0][0], HOSTS_URL, name);
  }
  const missing = recordingFetcher(() => jsonResponse(validHosts()));
  assert.equal(await deskEntry({ url: 'https://missing.tail12345.ts.net:7443/', selfUrl: SELF_URL, self: false, fetcher: missing.fetcher }), null);
  const nullRow = recordingFetcher(() => jsonResponse(mutated((h) => { h[3].url = null; })));
  assert.equal(await deskEntry({ url: WATCH_URL, selfUrl: SELF_URL, self: false, fetcher: nullRow.fetcher }), null);
});

test('状态、重定向、JSON、UTF-8 与 16KiB 边界都严格处理', async () => {
  const run = (respond) => { const rec = recordingFetcher(respond); return deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: rec.fetcher }); };
  assert.equal(await run(() => jsonResponse(validHosts(), 500)), null);
  assert.equal(await run(() => new Response('x', { status: 302, headers: { location: 'http://127.0.0.1:17443/check' } })), null);
  assert.equal(await run(() => jsonResponse('not json')), null);
  assert.equal(await run(() => jsonResponse({ hosts: validHosts() })), null);
  assert.equal(await run(() => new Response(null, { status: 200 })), null);
  assert.equal(await run(() => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })), null);
  assert.equal(await run(() => null), null);
  assert.equal(await run(() => { throw new Error('boom'); }), null);
  assert.equal(await run(async () => { throw new Error('boom'); }), null);

  const exact = JSON.stringify(validHosts());
  const padded = exact + ' '.repeat(16384 - new TextEncoder().encode(exact).length);
  assert.equal(new TextEncoder().encode(padded).length, 16384);
  assert.equal(await run(() => jsonResponse(padded)), 'http://127.0.0.1:17446/');
  assert.equal(await run(() => jsonResponse(`${padded} `)), null);
  assert.equal(await run(() => jsonResponse(`${exact}${' '.repeat(17000)}`)), null);
});

test('无 body 的假 Response 仍可经 text/json 回退读取，但不放宽校验', async () => {
  const byText = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(validHosts()) });
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: byText }), 'http://127.0.0.1:17446/');
  const byJson = async () => ({ ok: true, json: async () => validHosts() });
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: byJson }), 'http://127.0.0.1:17446/');
  const badJson = async () => ({ ok: true, json: async () => mutated((h) => { h[1].local = false; }) });
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: badJson }), null);
});

test('预中止不请求；请求中与读体中中止、以及忽略 signal 的慢 fetcher 都在限时内返回 null', async () => {
  const pre = new AbortController(); pre.abort();
  const recPre = recordingFetcher(() => jsonResponse(validHosts()));
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, signal: pre.signal, fetcher: recPre.fetcher }), null);
  assert.equal(recPre.calls.length, 0);

  const during = new AbortController();
  const hanging = (_url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const duringPromise = deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, signal: during.signal, fetcher: hanging });
  during.abort();
  assert.equal(await duringPromise, null);

  const bodyController = new AbortController();
  const stream = new ReadableStream({ start(ctrl) { ctrl.enqueue(new TextEncoder().encode('[{"local":false,"url":null},')); } });
  const bodyFetcher = async () => new Response(stream, { headers: { 'content-type': 'application/json' } });
  const bodyStarted = Date.now();
  const bodyPromise = deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, signal: bodyController.signal, fetcher: bodyFetcher });
  setTimeout(() => bodyController.abort(), 20);
  assert.equal(await bodyPromise, null);
  assert.ok(Date.now() - bodyStarted < 400);

  const slow = async () => { await new Promise((resolve) => setTimeout(resolve, 1200)); return jsonResponse(validHosts()); };
  const slowStarted = Date.now();
  assert.equal(await deskEntry({ url: PAD_URL, selfUrl: SELF_URL, self: false, fetcher: slow }), null);
  const elapsed = Date.now() - slowStarted;
  assert.ok(elapsed >= 400 && elapsed < 1100, `elapsed=${elapsed}`);
});
