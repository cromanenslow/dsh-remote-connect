// 屏幕桌面映射：仅用户点按时调用；只访本机适配器固定 /hosts，按行序映射回环端口，限时 500ms/16KiB，不跟随重定向、不带凭据，失败返回 null。
const HOSTS_URL = 'http://127.0.0.1:17443/hosts', SELF_DESK_URL = 'http://127.0.0.1:17443/';
const MAX_BYTES = 16 * 1024, TIMEOUT_MS = 500;
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', DESK_URL_RE = new RegExp(`^https://(${LABEL})\\.(${LABEL})\\.ts\\.net:7443/$`);
const parseDeskUrl = (value) => { const m = typeof value === 'string' ? DESK_URL_RE.exec(value) : null; return m ? { label: m[1], suffix: `.${m[2]}.ts.net` } : null; };
function mappedPort(hosts, url, selfUrl, selfInfo, isSelf) {
  if (!Array.isArray(hosts) || hosts.length !== 4) return null;
  const labels = new Set(), urls = new Set(); let locals = 0, matched = -1;
  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]; if (!host || typeof host !== 'object' || Array.isArray(host) || Object.keys(host).sort().join(',') !== 'local,url' || typeof host.local !== 'boolean') return null;
    if (host.local) { locals++; if (host.url !== selfUrl) return null; }
    if (host.url === null) continue;
    const parsed = parseDeskUrl(host.url);
    if (!parsed || parsed.suffix !== selfInfo.suffix || urls.has(host.url) || labels.has(parsed.label)) return null;
    urls.add(host.url); labels.add(parsed.label);
    if (!host.local && host.url === url) matched = i;
  }
  if (locals !== 1) return null;
  if (isSelf) return url === selfUrl ? SELF_DESK_URL : null;
  return matched >= 0 ? `http://127.0.0.1:${17444 + matched}/` : null;
}
export async function deskEntry({ url, selfUrl, self, signal, fetcher = fetch } = {}) {
  try {
    const target = parseDeskUrl(url), selfInfo = parseDeskUrl(selfUrl), isSelf = self === true;
    if (!target || !selfInfo || target.suffix !== selfInfo.suffix || typeof fetcher !== 'function') return null;
    if ((isSelf && url !== selfUrl) || signal?.aborted) return null;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onExternalAbort, { once: true });
    let timer; const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, TIMEOUT_MS); });
    const work = (async () => {
      try {
        const res = await fetcher(HOSTS_URL, { method: 'GET', redirect: 'manual', credentials: 'omit', signal: controller.signal });
        if (!res || res.ok === false || res.redirected === true || res.type === 'opaqueredirect' || controller.signal.aborted) return null;
        if (typeof res.status === 'number' ? !(res.status >= 200 && res.status < 300) : res.ok !== true) return null;
        let text;
        if (res.body?.getReader) {
          const reader = res.body.getReader();
          controller.signal.addEventListener('abort', () => { reader.cancel().catch(() => {}); }, { once: true });
          const chunks = []; let total = 0;
          for (;;) { const { done, value } = await reader.read(); if (done) break; total += value.byteLength;
            if (total > MAX_BYTES) { await reader.cancel().catch(() => {}); return null; } chunks.push(value); }
          const bytes = new Uint8Array(total); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } else if (typeof res.text === 'function') text = await res.text();
        else if (typeof res.json === 'function') text = JSON.stringify(await res.json());
        else return null;
        if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_BYTES) return null;
        return controller.signal.aborted ? null : mappedPort(JSON.parse(text), url, selfUrl, selfInfo, isSelf);
      } catch { return null; }
    })();
    try { return await Promise.race([work, deadline]); }
    catch { return null; }
    finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onExternalAbort); }
  } catch { return null; }
}
