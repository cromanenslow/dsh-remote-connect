import { createServer, request, STATUS_CODES } from 'node:http'
import { once } from 'node:events'

// Tailnet entry: a loopback-only reverse proxy in front of the DSH web
// listener, for the case where Tailscale Serve terminates HTTPS on a
// MagicDNS name and forwards plain HTTP to 127.0.0.1:<listenPort>.
//
// Nothing here names a concrete machine: the only accepted authority is a
// precise Tailscale MagicDNS name of the form
//   <machine>.<tail...>.ts.net:8443
// (one lowercase DNS label, a network label starting with "tail", suffix
// "ts.net", port 8443). The browser-facing origin is always
// https://<authority>; the upstream is always the loopback DSH listener.
//
// Security posture (unchanged from the standalone entry this was extracted
// from): Node's strict HTTP parser validates both legs, duplicate
// security-sensitive headers are refused rather than folded, hop-by-hop and
// forwarding headers (X-Forwarded-*, X-Real-IP, Tailscale-*) are dropped,
// and the validated Host/Origin pair is forwarded untouched so the upstream
// DSH listener re-runs its own trusted-host / Origin fence on it. Replaying
// a Host header therefore cannot bypass the upstream check.

const loopback = '127.0.0.1'

// One DNS label: lowercase alphanumerics and interior hyphens, 1-63 chars.
const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
// The tailnet label always starts with "tail" followed by more label text
// (e.g. a generated suffix), itself a valid DNS label.
const TAILNET_LABEL = 'tail[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?'

/** The only authority shape this entry will serve: *.tail*.ts.net:8443. */
export const TAILNET_AUTHORITY_PATTERN =
  new RegExp(`^${DNS_LABEL}\\.${TAILNET_LABEL}\\.ts\\.net:8443$`)

/**
 * Whether `value` is exactly a <machine>.<tail...>.ts.net:8443 authority.
 * @param {unknown} value candidate authority string.
 * @returns {boolean}
 */
export function isTailnetAuthority(value) {
  return typeof value === 'string' && TAILNET_AUTHORITY_PATTERN.test(value)
}

const UPSTREAM_ORIGIN = 'http://127.0.0.1:3080'

/**
 * Decide the tailnet authority from DSH's own invocation configuration.
 *
 * Returns the authority only when all three configured facts line up:
 * - `publicUrl` is exactly https://<authority>/dsh/ (the trailing slash is
 *   optional, matching DSH's own public-URL normalization) for an authority
 *   matching {@link TAILNET_AUTHORITY_PATTERN};
 * - `trustedHosts` (the `--trusted-host` authorities) contains that exact
 *   authority string, port included;
 * - `origin`, i.e. `ctx.webServer.getOrigin()`, is the loopback listener
 *   http://127.0.0.1:3080 this entry is meant to front.
 *
 * Anything else — missing, malformed, or mismatched configuration — yields
 * null, and no entry must be started. A public URL alone grants no trust in
 * DSH, which is why the trusted-hosts membership is required as well.
 * @param {{publicUrl?: unknown, trustedHosts?: unknown, origin?: unknown}} input
 *   Values read from `ctx.webStartup` and `ctx.webServer.getOrigin()`.
 * @returns {string|null} the validated authority, or null.
 */
export function configuredAuthority(input) {
  if (!input || typeof input !== 'object') return null
  const { publicUrl, trustedHosts, origin } = input
  if (origin !== UPSTREAM_ORIGIN) return null
  if (typeof publicUrl !== 'string' || /[\u0000-\u0020\u007f]/.test(publicUrl)) return null
  const match = /^https:\/\/([^/?#\\]+)\/dsh\/?$/.exec(publicUrl)
  if (!match || !isTailnetAuthority(match[1])) return null
  if (!Array.isArray(trustedHosts) || !trustedHosts.includes(match[1])) return null
  return match[1]
}

// A webServer provider can precede its asynchronous listen(). Never hold up
// Cordis boot waiting for that listener, and never bind the proxy on a guess.
export function attachTailnetEntry({webStartup,webServer}, {listen=listenTailnet,delay=250,attempts=120,warn=console.warn}={}) {
  let stopped=false, timer, current, entry
  function schedule() {
    if(stopped) return
    if(--attempts<=0) { warn('[dsh-cross-sync] Private Web entry unavailable: listener not ready'); return }
    timer=setTimeout(begin,delay)
    timer.unref?.()
  }
  async function attempt() {
    let origin
    try { origin=webServer.getOrigin() } catch { schedule();return }
    const authority=configuredAuthority({publicUrl:webStartup.publicUrl,trustedHosts:webStartup.trustedHosts,origin})
    if(!authority || stopped) return
    try { entry=await listen(authority) }
    catch (e) {
      // Allow an earlier plugin revision time to release its own socket, never
      // signal, reconfigure or send requests to a process occupying that port.
      if(e?.code==='EADDRINUSE') schedule()
      else if(!stopped) warn('[dsh-cross-sync] Private Web entry unavailable:', e?.code || 'setup failed')
    }
  }
  function begin(){ if(!stopped) current=attempt() }
  if(webStartup?.publicUrl && webStartup.trustedHosts?.length) begin()
  return async () => {
    stopped=true
    clearTimeout(timer)
    await current
    await entry?.close()
  }
}

const hop = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect'])

function route(target) {
  if (/[^\x21-\x7e]|[#\\]|%(?![\da-f]{2})/i.test(target)) return
  const path = target.split('?', 1)[0]
  if (path === '/dsh') return { redirect: '/dsh/' + target.slice(4) }
  if (!path.startsWith('/dsh/') || path.includes('//')) return
  // Do not normalize input: preserve exact request bytes, including the query.
  for (const part of path.split('/')) {
    const decoded = decodeURIComponent(part)
    if (/^(?:\.|\.\.)$|[\x00-\x1f\x7f/\\?#]|%[a-f\d]{2}/i.test(decoded)) return
  }
  return { path: target.slice(4) }
}

function cookieScope(line) {
  const [pair, ...attributes] = line.split(';')
  const keep = attributes.filter(a => !/^\s*(?:path|domain|secure)\s*(?:=|$)/i.test(a))
  return [pair, ...keep, ' Path=/dsh/', ' Secure'].join(';')
}

// Use Node's strict parser on both legs. Never copy raw framing or rely on its
// duplicate-header folding for security-sensitive fields.
function headers(message, inbound, ws, authority, origin) {
  if (message.rawHeaders.length > 512) return // stay below downstream field limits
  const h = message.headersDistinct
  if (inbound && (h.host?.length !== 1 || h.host[0] !== authority ||
    (h.origin && (h.origin.length !== 1 || h.origin[0] !== origin)))) return
  if (h.authorization?.length > 1 || h['content-length']?.length > 1 || h.expect) return
  if (h['transfer-encoding'] && (h['content-length'] ||
    h['transfer-encoding'].length !== 1 || !/^chunked$/i.test(h['transfer-encoding'][0]))) return
  const tokens = (h.connection ?? []).flatMap(v => v.toLowerCase().split(',').map(t => t.trim()))
  // Refuse nominated end-to-end headers instead of silently dropping Origin,
  // authentication or framing. Only the websocket upgrade may cross both legs.
  if (tokens.some(t => !['close', 'keep-alive', 'upgrade', 'te'].includes(t))) return
  if (ws) {
    if (!tokens.includes('upgrade') || tokens.includes('close') || h.upgrade?.length !== 1 ||
      !/^websocket$/i.test(h.upgrade[0]) || h['transfer-encoding'] || h['content-length']) return
    if (inbound && (h['sec-websocket-version']?.length !== 1 || h['sec-websocket-version'][0] !== '13' ||
      h['sec-websocket-key']?.length !== 1 || !/^[A-Za-z0-9+/]{22}==$/.test(h['sec-websocket-key'][0]))) return
    if (!inbound && h['sec-websocket-accept']?.length !== 1) return
  } else if (tokens.includes('upgrade') || h.upgrade) return
  if (!inbound) {
    // Only the two relative redirects emitted by the upstream auth flow are valid.
    if (h.refresh || h.location?.length > 1) return
    if (h.location && !(message.statusCode === 303 && h.location[0] === './') &&
      !(message.statusCode === 302 && h.location[0] === './api/remote.mux')) return
  }

  const out = Object.create(null)
  for (const [name, values] of Object.entries(h)) {
    if (hop.has(name) || /^(?:forwarded$|x-forwarded-|x-real-ip$|tailscale-)/.test(name)) continue
    if (!inbound && name === 'set-cookie') out[name] = values.map(cookieScope)
    else out[name] = values.length === 1 ? values[0] : values
  }
  if (ws) {
    out.connection = 'Upgrade'
    out.upgrade = 'websocket'
  } else if (inbound) {
    out.connection = 'close'
    if (h['transfer-encoding']) out['transfer-encoding'] = 'chunked'
  }
  return out
}

function rejectSocket(socket, status) {
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`)
  socket.destroySoon()
}

function handle(req, res, head, port, track, authority, origin) {
  const ws = !res
  const client = req.socket
  const fail = (status, extra = {}) => {
    if (client.destroyed || client.writableEnded) return
    if (ws) return rejectSocket(client, status)
    if (res.headersSent) return res.destroy()
    res.writeHead(status, { connection: 'close', 'cache-control': 'no-store', ...extra }).end()
  }
  let target, fields
  try {
    fields = headers(req, true, ws, authority, origin)
    target = route(req.url)
  } catch { return fail(400) }
  if (!fields) return fail(403)
  if (!target) return fail(400)
  if (target.redirect) return ws ? fail(400) : fail(308, { location: target.redirect })
  if (ws && req.method !== 'GET') return fail(400)

  const upstream = request({ hostname: loopback, port, path: target.path,
    method: req.method, headers: fields, agent: false })
  upstream.on('socket', track)
  upstream.on('error', () => fail(502))
  const cancel = () => upstream.destroy()
  const downstream = res ?? client
  downstream.once('close', cancel)
  req.once('error', cancel)
  upstream.on('response', reply => {
    reply.on('error', () => fail(502))
    const safe = headers(reply, false, false, authority, origin)
    if (!safe || ws) {
      reply.destroy()
      return fail(safe && reply.statusCode >= 400 ? reply.statusCode : 502)
    }
    res.writeHead(reply.statusCode, safe)
    res.flushHeaders()
    reply.pipe(res)
  })
  upstream.on('upgrade', (reply, peer, first) => {
    const safe = headers(reply, false, true, authority, origin)
    if (!ws || !safe || reply.statusCode !== 101 || client.destroyed) {
      peer.destroy()
      return fail(502)
    }
    peer.once('close', () => client.destroy())
    client.once('close', () => peer.destroy())
    const lines = ['HTTP/1.1 101 Switching Protocols']
    for (const [name, values] of Object.entries(safe)) {
      for (const v of [values].flat()) lines.push(`${name}: ${v}`)
    }
    client.write(lines.join('\r\n') + '\r\n\r\n', 'latin1')
    if (first.length) client.write(first)
    if (head.length) peer.write(head)
    peer.pipe(client).pipe(peer)
  })
  if (ws) upstream.end()
  else req.pipe(upstream)
}

/**
 * Start the tailnet entry listener on 127.0.0.1, proxying to the loopback
 * DSH listener. Only ever call this with an authority returned by
 * {@link configuredAuthority} (or one passing {@link isTailnetAuthority}).
 * @param {string} authority validated <machine>.<tail...>.ts.net:8443 authority.
 * @param {number} [listenPort=31781] loopback port Tailscale Serve forwards to; 0 picks a free port.
 * @param {number} [targetPort=3080] loopback port of the DSH web listener.
 * @returns {Promise<{port: number, close: () => Promise<void>}>} the bound port and an idempotent close.
 * @throws {TypeError} when the authority or a port is not acceptable.
 */
export async function listenTailnet(authority, listenPort = 31781, targetPort = 3080) {
  if (!isTailnetAuthority(authority)) {
    throw new TypeError('tailnet-entry: authority must be a <machine>.<tail...>.ts.net:8443 MagicDNS authority')
  }
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new TypeError('tailnet-entry: listenPort must be an integer between 0 and 65535')
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new TypeError('tailnet-entry: targetPort must be an integer between 1 and 65535')
  }
  const origin = `https://${authority}`
  const sockets = new Set()
  let closing = false
  let closePromise
  function track(socket) {
    socket.on('error', () => socket.destroy())
    if (closing) return socket.destroy()
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  const server = createServer({ maxHeaderSize: 16384, headersTimeout: 15000 })
  server.maxHeadersCount = 0 // no silent truncation of duplicate Host / Origin
  server.on('connection', track)
  server.on('checkContinue', (_, res) => res.writeHead(417, { connection: 'close' }).end())
  server.on('connect', (_, socket) => rejectSocket(socket, 405))
  server.on('request', (req, res) => handle(req, res, null, targetPort, track, authority, origin))
  server.on('upgrade', (req, socket, head) => handle(req, null, head, targetPort, track, authority, origin))
  server.listen(listenPort, loopback)
  await once(server, 'listening')
  return {
    port: server.address().port,
    close() {
      // Idempotent: the plugin effect disposer and test teardown may both close.
      closePromise ??= (async () => {
        closing = true
        const stopped = new Promise(resolve => server.close(() => resolve()))
        const released = [...sockets].map(socket => new Promise(resolve => {
          socket.once('close', resolve)
          socket.destroy()
        }))
        await Promise.all([stopped, ...released])
      })()
      return closePromise
    }
  }
}
