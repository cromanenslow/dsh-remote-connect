import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { listenTailnet, configuredAuthority, isTailnetAuthority, attachTailnetEntry } from '../lib/tailnet-entry.js'

// All names below are fake fixtures standing in for MagicDNS configuration.
const host = '127.0.0.1'
const authority = 'unit-test-host.tailunit123.ts.net:8443'
const origin = `https://${authority}`
const auth = { host: authority, origin, cookie: 'session=fake-test-cookie' }
const good = {
  publicUrl: `${origin}/dsh/`,
  trustedHosts: ['example.invalid', authority],
  origin: 'http://127.0.0.1:3080',
}

test('Web startup may bind late; effect waits without blocking boot and handles an occupied port', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[],warnings=[]
  let reads=0, closed=0
  const dispose=attachTailnetEntry({webStartup:good,webServer:{getOrigin(){if(!reads++) throw Error('not yet listening');return good.origin}}},
    {warn:m=>warnings.push(m),listen:async name=>{calls.push(name);if(calls.length===1) throw Object.assign(Error(),{code:'EADDRINUSE'});return {close(){closed++}}}})
  assert.deepEqual(calls,[])
  t.mock.timers.tick(250);await Promise.resolve();t.mock.timers.tick(250)
  await dispose()
  assert.deepEqual(calls,[authority,authority]);assert.equal(closed,1);assert.deepEqual(warnings,[])
})

test('Web startup is fail closed on mismatch, missing flags, persistent bind failure and early unload', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let calls=0,reads=0,warnings=0
  const start=(webStartup,getOrigin)=>attachTailnetEntry({webStartup,webServer:{getOrigin}},
    {attempts:2,warn:()=>{warnings++},listen:async()=>{calls++}})
  const absent=()=>{reads++;throw Error('not listening')}
  await start({},absent)();await start(good,()=> 'https://127.0.0.1:3080')();await start(good,absent)()
  t.mock.timers.tick(1000);assert.equal(reads,1)
  const dispose=start(good,absent);t.mock.timers.tick(1000);await dispose()
  assert.equal(reads,3);assert.equal(warnings,1);assert.equal(calls,0)
})

test('configuredAuthority accepts only the exact configured trio', () => {
  assert.equal(isTailnetAuthority(authority), true)
  assert.equal(isTailnetAuthority('a.tail1.ts.net:8443'), true)
  assert.equal(configuredAuthority(good), authority)
  // DSH normalizes a public-URL path to a trailing slash; the unslashed
  // spelling of the same configured root is the same configuration.
  assert.equal(configuredAuthority({ ...good, publicUrl: origin + '/dsh' }), authority)

  const rejected = [
    // publicUrl deviations
    { ...good, publicUrl: `http://${authority}/dsh/` },
    { ...good, publicUrl: `${origin}/` },
    { ...good, publicUrl: `${origin}/other/` },
    { ...good, publicUrl: `${origin}/dsh/extra/` },
    { ...good, publicUrl: `${origin}/dsh/?x=1` },
    { ...good, publicUrl: `${origin}/dsh/#frag` },
    { ...good, publicUrl: `https://${authority.replace(':8443', '')}/dsh/` },
    { ...good, publicUrl: `https://${authority.replace(':8443', ':443')}/dsh/` },
    { ...good, publicUrl: 'https://unit-test-host.example.ts.net:8443/dsh/' },
    { ...good, publicUrl: 'https://deep.unit-test-host.tailunit123.ts.net:8443/dsh/' },
    { ...good, publicUrl: 'https://UNIT-TEST-HOST.tailunit123.ts.net:8443/dsh/' },
    { ...good, publicUrl: 'https://-bad.tailunit123.ts.net:8443/dsh/' },
    { ...good, publicUrl: 'https://bad-.tailunit123.ts.net:8443/dsh/' },
    { ...good, publicUrl: 'https://bad_label.tailunit123.ts.net:8443/dsh/' },
    { ...good, publicUrl: 'https://unit-test-host.tailunit123.ts.net:8443/dsh/ ' },
    { ...good, publicUrl: undefined },
    { ...good, publicUrl: null },
    // trustedHosts deviations: the exact authority (port included) is required
    { ...good, trustedHosts: [] },
    { ...good, trustedHosts: ['example.invalid'] },
    { ...good, trustedHosts: [authority.replace(':8443', '')] },
    { ...good, trustedHosts: undefined },
    { ...good, trustedHosts: authority },
    // origin deviations: the entry only fronts the loopback listener
    { ...good, origin: 'https://127.0.0.1:3080' },
    { ...good, origin: 'http://127.0.0.1:3999' },
    { ...good, origin: 'http://[::1]:3080' },
    { ...good, origin: 'http://127.0.0.1:3080/' },
    { ...good, origin: undefined },
    // mismatched pairings and garbage input
    { publicUrl: 'https://other-host.tailunit123.ts.net:8443/dsh/', trustedHosts: [authority], origin: good.origin },
    null, undefined, 'nope', 42, {},
  ]
  for (const input of rejected) {
    assert.equal(configuredAuthority(input), null, JSON.stringify(input))
  }
  for (const bad of ['example.com:8443', 'unit-test-host.tailunit123.ts.net',
    'unit-test-host.tailunit123.ts.net:443', 'unit-test-host.xtailunit123.ts.net:8443',
    'unit-test-host.tailunit123.ts.net:8443 ', '', null, undefined, 8443]) {
    assert.equal(isTailnetAuthority(bad), false, String(bad))
  }
})

test('listenTailnet refuses non-MagicDNS authorities and bad ports', async () => {
  await assert.rejects(listenTailnet('example.com:8443', 0, 3080), TypeError)
  await assert.rejects(listenTailnet('unit-test-host.tailunit123.ts.net', 0, 3080), TypeError)
  await assert.rejects(listenTailnet(undefined, 0, 3080), TypeError)
  await assert.rejects(listenTailnet(authority, -1, 3080), TypeError)
  await assert.rejects(listenTailnet(authority, 0.5, 3080), TypeError)
  await assert.rejects(listenTailnet(authority, 0, 0), TypeError)
  await assert.rejects(listenTailnet(authority, 0, '3080'), TypeError)
})

async function fixture(t, handler) {
  const app = http.createServer(handler)
  app.listen(0, host)
  await once(app, 'listening')
  t.after(() => app.close())
  // Port 0: an OS-assigned temporary port, never the production entry port.
  const proxy = await listenTailnet(authority, 0, app.address().port)
  t.after(proxy.close)
  assert.ok(proxy.port > 0)
  const send = (path, headers = auth, method = 'GET') => http.request({
    host, port: proxy.port, path, headers, method, agent: false })
  async function get(...args) {
    const req = send(...args)
    req.end()
    const [res] = await once(req, 'response')
    res.resume()
    await once(res, 'end')
    return res
  }
  return { app, proxy, send, get }
}

test('auth stays upstream; each cookie is scoped separately; redirects are confined', async t => {
  const { get } = await fixture(t, (req, res) => {
    assert.equal(req.headers.host, authority)
    assert.equal(req.headers['x-forwarded-for'], undefined)
    assert.equal(req.headers['proxy-authorization'], undefined)
    assert.equal(req.headers.connection, 'close')
    if (req.headers.cookie !== auth.cookie) return res.writeHead(401).end()
    assert.equal(req.headers.origin, origin)
    if (req.url === '/redirect') return res.writeHead(303, { location: '//other.invalid/' }).end()
    if (req.url === '/mux') return res.writeHead(302, { location: './api/remote.mux' }).end()
    assert.equal(req.url, '/?a=1&b=%2F')
    res.writeHead(303, { location: './', 'set-cookie': [
      'a=1; Path=/; HttpOnly; SameSite=Strict', 'b=2; Secure; PATH=/old; Max-Age=0; Domain=example.invalid'
    ] }).end()
  })
  assert.equal((await get('/dsh/', { host: authority })).statusCode, 401)
  const r = await get('/dsh/?a=1&b=%2F', { ...auth, 'x-forwarded-for': 'ignored', 'proxy-authorization': 'dummy' })
  assert.equal(r.statusCode, 303)
  assert.equal(r.headers.location, './')
  assert.deepEqual(r.headers['set-cookie'], ['a=1; HttpOnly; SameSite=Strict; Path=/dsh/; Secure',
    'b=2; Max-Age=0; Path=/dsh/; Secure'])
  assert.equal((await get('/dsh/mux')).headers.location, './api/remote.mux')
  assert.equal((await get('/dsh/redirect')).statusCode, 502)
})

test('reject wrong authority, duplicate headers, malformed targets and ambiguous framing', async t => {
  let count = 0
  const { get, proxy } = await fixture(t, (_, res) => { count++; res.end() })
  const bare = await get('/dsh?q=one')
  assert.equal(bare.statusCode, 308)
  assert.equal(bare.headers.location, '/dsh/?q=one')
  for (const path of ['/', '/dshx', '/dsh//x', '/dsh/../', '/dsh/%2E.', '/dsh/%252F',
    '/dsh/%2f', '/dsh/%5C', '/dsh/%00', '/dsh/%ZZ', '/dsh/%ff', 'https://example.invalid/dsh/']) {
    assert.equal((await get(path)).statusCode, 400, path)
  }
  for (const extra of [{ host }, { origin: 'null' }, { origin: 'http://' + authority },
    { origin: origin + '/' }, { origin: origin.replace('8443', '7443') }, { connection: 'Origin' }]) {
    assert.equal((await get('/dsh/', { ...auth, ...extra })).statusCode, 403)
  }
  for (const line of [`Host: ${authority}`, `Origin: ${origin}`, 'Content-Length: 0\r\nTransfer-Encoding: chunked']) {
    const socket = net.connect(proxy.port, host)
    socket.write(`GET /dsh/ HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${origin}\r\n${line}\r\nConnection: close\r\n\r\n`)
    const [data] = await once(socket, 'data')
    assert.match(data.toString(), /^HTTP\/1.1 40[03]/)
    socket.destroy()
  }
  assert.equal(count, 0)
})

test('upload and SSE stream before either side completes', { timeout: 4000 }, async t => {
  const { send } = await fixture(t, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream')
    req.on('data', data => res.write(data))
    req.on('end', () => res.end())
  })
  const req = send('/dsh/api/test', auth, 'POST')
  req.write('first')
  const [res] = await once(req, 'response')
  assert.equal(String((await once(res, 'data'))[0]), 'first')
  req.end('second')
  assert.equal(String((await once(res, 'data'))[0]), 'second')
})

test('unload aborts a streaming upstream and idle downstream', { timeout: 4000 }, async t => {
  let upstreamClosed
  const { proxy, send } = await fixture(t, (_, res) => {
    upstreamClosed = once(res, 'close')
    res.write('open')
  })
  const idle = net.connect(proxy.port, host)
  const idleClosed = once(idle, 'close')
  const req = send('/dsh/events')
  req.end()
  const [res] = await once(req, 'response')
  res.resume()
  const aborted = once(res, 'aborted')
  await proxy.close()
  await Promise.all([idleClosed, upstreamClosed, aborted])
  // close() is idempotent, as an effect disposer plus teardown may both call it.
  await proxy.close()
})

test('WebSocket upgrade checks Origin, relays auth refusal, preserves both heads and releases sockets', { timeout: 4000 }, async t => {
  const { app, proxy, get } = await fixture(t)
  let upgrades = 0
  app.on('upgrade', (req, socket, head) => {
    upgrades++
    assert.equal(req.headers.host, authority)
    assert.equal(req.headers.origin, origin)
    assert.equal(req.url, '/api/ws')
    if (!req.headers.cookie) return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\nwelcome')
    if (head.length) socket.write(head)
    socket.pipe(socket)
    socket.on('end', () => socket.end())
  })
  const upgrade = { host: authority, origin, connection: 'Upgrade', upgrade: 'websocket',
    'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }
  assert.equal((await get('/dsh/api/ws', { ...upgrade, origin: 'null' })).statusCode, 403)
  assert.equal((await get('/dsh/api/ws', upgrade)).statusCode, 401)
  const client = net.connect(proxy.port, host)
  client.write(`GET /dsh/api/ws HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${origin}\r\nCookie: fixture=ok\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\nhello`)
  let data = ''
  while (!data.endsWith('welcomehello')) data += (await once(client, 'data'))[0]
  assert.match(data, /^HTTP\/1.1 101 /)
  assert.match(data, /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i)
  assert.equal(upgrades, 2)
  client.write('next')
  assert.equal(String((await once(client, 'data'))[0]), 'next')
  const closed = once(client, 'close')
  await proxy.close()
  await closed
  const rebound = net.createServer().listen(proxy.port, host)
  await once(rebound, 'listening')
  rebound.close()
})
