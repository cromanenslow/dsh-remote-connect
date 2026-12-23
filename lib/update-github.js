import { compareVersions, MAX_RELEASE_WIRE_BYTES, UPDATE_PACKAGE_NAME } from './update-release.js';

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const ASSET_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const ASSET = 'dsh-cross-sync-signed.json';
const API_HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
const OWNER_REPO = /^([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38})\/([a-z0-9._-]{1,100})$/i;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const DEADLINE_MS = 45_000;

const failure = detail => new Error(`GitHub plugin update: ${detail}`);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => Number.isSafeInteger(id) && id > 0;

export function normalizeGithubRepository(value) {
  const match = typeof value === 'string' && value.length <= 140 ? OWNER_REPO.exec(value) : null;
  if (!match || match[0] !== value || match[2] === '.' || match[2] === '..') {
    throw failure('expected a GitHub repository in owner/repo format');
  }
  return value.toLowerCase();
}

function abortError(timedOut) {
  const error = failure(timedOut ? 'request timed out' : 'request cancelled');
  error.name = timedOut ? 'TimeoutError' : 'AbortError';
  return error;
}

function discard(response) {
  if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
}

// One deadline covers API metadata, redirects and the body, not just the headers.
async function transport({ repository, token, signal, request }, action) {
  const repo = normalizeGithubRepository(repository);
  if (typeof token !== 'string' || !/^[a-z0-9_-]{1,512}$/i.test(token) || /\s/.test(token)) {
    throw failure('a GitHub access token is required');
  }
  const controller = new AbortController();
  const active = controller.signal;
  const onAbort = () => controller.abort(abortError(false));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(abortError(true)), DEADLINE_MS);

  async function wait(operation) {
    active.throwIfAborted();
    let abort;
    try {
      return await Promise.race([
        new Promise((_, reject) => {
          abort = () => reject(active.reason);
          active.addEventListener('abort', abort, { once: true });
        }),
        operation(),
      ]);
    } finally { active.removeEventListener('abort', abort); }
  }

  async function send(url, { method = 'GET', headers, body, authenticate = true } = {}) {
    try {
      return await wait(async () => {
        const response = await request(url, {
          method, redirect: 'manual', credentials: 'omit', signal: active,
          headers: authenticate ? { ...API_HEADERS, ...headers, Authorization: `Bearer ${token}` } : headers,
          ...(body === undefined ? {} : { body }),
        });
        if (active.aborted) discard(response);
        active.throwIfAborted();
        return response;
      });
    } catch {
      active.throwIfAborted();
      // fetch failures can surface the request or a presigned URL in their cause.
      throw failure('network request failed');
    }
  }

  async function readBytes(response, limit, what) {
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
      discard(response);
      throw failure(`${what} exceeds the size limit`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw failure(`${what} has no response body`);
    const chunks = [];
    let size = 0, done = false;
    try {
      for (;;) {
        let step;
        try { step = await wait(() => reader.read()); }
        catch { active.throwIfAborted(); throw failure(`${what} could not be read`); }
        if (step.done) { done = true; break; }
        size += step.value.byteLength;
        if (size > limit) throw failure(`${what} exceeds the size limit`);
        if (step.value.byteLength) chunks.push(step.value);
      }
      return Buffer.concat(chunks, size);
    } finally {
      if (!done) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  const endpoint = `${API}/repos/${repo}`;
  const api = (route, options) => send(`${endpoint}${route}`, options);
  async function metadata(response, what, status = 200) {
    requireStatus(response, what, status);
    return parseJSON(await readBytes(response, MAX_METADATA_BYTES, what), what);
  }

  async function checkPrivate() {
    const value = await metadata(await api(''), 'repository metadata');
    if (value?.private !== true || (value.visibility !== undefined && value.visibility !== 'private')
      || typeof value.full_name !== 'string' || value.full_name.toLowerCase() !== repo) {
      throw failure('repository must be private and match the configured owner/repo');
    }
  }

  async function list(route, what, select, { absent = false } = {}) {
    const selected = new Map();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await api(`${route}?per_page=${PAGE_SIZE}&page=${page}`);
      if (response.status === 404 && absent && page === 1) {
        discard(response);
        return [];
      }
      const rows = await metadata(response, what);
      if (!Array.isArray(rows) || rows.length > PAGE_SIZE) throw failure(`${what} is invalid`);
      for (const row of rows) {
        if (!validId(row?.id) || selected.has(row.id)) throw failure(`${what} changed during pagination or is invalid`);
        selected.set(row.id, select(row));
      }
      // Read only the rel marker, never the API's supplied URLs.
      const next = /\brel\s*=\s*"next"/i.test(response.headers.get('link') ?? '');
      if (!next && rows.length < PAGE_SIZE) return [...selected.values()].filter(Boolean);
    }
    throw failure(`${what} exceeds the pagination limit`);
  }

  async function getAsset(asset, { absent = false } = {}) {
    let response = await api(`/releases/assets/${asset.id}`, { headers: { Accept: 'application/octet-stream' } });
    if (response.status === 302) {
      const location = response.headers.get('location');
      discard(response);
      const url = assetRedirect(location, token);
      response = await send(url, { authenticate: false, headers: { Accept: 'application/octet-stream' } });
    }
    if (response.status === 404 && absent) {
      discard(response);
      return null;
    }
    requireStatus(response, 'signed asset download');
    const bytes = await readBytes(response, MAX_RELEASE_WIRE_BYTES, 'signed asset');
    if (bytes.length !== asset.size) throw failure('signed asset size does not match release metadata');
    return bytes;
  }

  try { return await action({ repo, api, send, metadata, checkPrivate, list, getAsset }); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function requireStatus(response, what, status = 200) {
  if (response.status === status) return;
  discard(response);
  throw failure(`${what} failed (HTTP ${Number.isInteger(response.status) ? response.status : 'unknown'})`);
}

function parseJSON(bytes, what) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw failure(`${what} is not valid JSON`); }
}

function assetRedirect(location, token) {
  if (typeof location === 'string' && location.length <= 8192 && /^https:\/\/[a-z0-9.-]+\//i.test(location)
    && !/[\x00-\x20\x7f\\#]/.test(location)) {
    try {
      const url = new URL(location);
      // Even an approved CDN URL must not be an echo of the API credential.
      if (url.protocol === 'https:' && ASSET_HOSTS.has(url.hostname) && !decodeURIComponent(url.href).includes(token)) return url.href;
    } catch { /* Do not include the supplied URL in errors. */ }
  }
  throw failure('signed asset redirect is not an approved GitHub HTTPS URL');
}

function releaseMetadata(row) {
  if (!validId(row?.id) || typeof row.tag_name !== 'string' || typeof row.draft !== 'boolean') {
    throw failure('release metadata is invalid');
  }
  return { id: row.id, tag: row.tag_name, draft: row.draft };
}

function versionForTag(tag) {
  if (tag[0] !== 'v') return null;
  const version = tag.slice(1);
  try { compareVersions(version, version); return version; }
  catch { return null; }
}

function assetMetadata(row) {
  if (row?.name !== ASSET) return null;
  if (!validId(row.id) || row.state !== 'uploaded' || !validId(row.size) || row.size > MAX_RELEASE_WIRE_BYTES) {
    throw failure('signed asset metadata is invalid or exceeds the size limit');
  }
  return { id: row.id, size: row.size };
}

function unique(rows, what) {
  if (rows.length > 1) throw failure(`multiple ${what}; refusing an ambiguous release`);
  return rows[0];
}

async function signedAsset(client, id, options) {
  return unique(await client.list(`/releases/${id}/assets`, 'release asset list', assetMetadata, options), 'signed assets');
}

function checkEnvelope(value, version) {
  const signature = value?.signature;
  if (!isRecord(value) || Object.keys(value).length !== 3 || !['manifest', 'payload', 'signature'].every(key => Object.hasOwn(value, key))
    || !isRecord(value.manifest) || !isRecord(value.payload)
    || value.manifest.name !== UPDATE_PACKAGE_NAME || value.manifest.schema !== 1 || value.manifest.version !== version
    || typeof signature !== 'string' || !/^[a-z0-9+/]{86}==$/i.test(signature) || signature.length !== 88
    || Buffer.from(signature, 'base64').toString('base64') !== signature) {
    throw failure('asset is not the signed plugin envelope for this exact version');
  }
}

export async function readGithubRelease({ repository, token, installedVersion, signal, request = globalThis.fetch }) {
  compareVersions(installedVersion, installedVersion);
  return transport({ repository, token, signal, request }, async client => {
    await client.checkPrivate();
    const rows = await client.list('/releases', 'release list', releaseMetadata);
    let latest, ambiguous = false;
    for (const row of rows) {
      if (row.draft) continue;
      const version = versionForTag(row.tag);
      if (!version || compareVersions(version, installedVersion) <= 0) continue;
      const order = latest ? compareVersions(version, latest.version) : 1;
      if (order > 0) { latest = { ...row, version }; ambiguous = false; }
      else if (order === 0) ambiguous = true;
    }
    if (ambiguous) throw failure('multiple releases have the highest version precedence');
    if (!latest) return { release: null };
    const asset = await signedAsset(client, latest.id, { absent: true });
    if (!asset) return { release: null, unavailableVersion: latest.version }; // Never fall back to an older or unsigned release.
    const bytes = await client.getAsset(asset, { absent: true });
    if (!bytes) return { release: null, unavailableVersion: latest.version };
    const release = parseJSON(bytes, 'signed asset');
    checkEnvelope(release, latest.version);
    // Only the caller has the locally pinned public key; it must verify before installing.
    return { release };
  });
}

export async function publishGithubRelease({ repository, token, release, signal, request = globalThis.fetch }) {
  const version = release?.manifest?.version;
  compareVersions(version, version);
  checkEnvelope(release, version);
  let bytes;
  try { bytes = Buffer.from(JSON.stringify(release)); }
  catch { throw failure('signed envelope cannot be serialized'); }
  if (bytes.length > MAX_RELEASE_WIRE_BYTES) throw failure('signed envelope exceeds the size limit');
  const tag = `v${version}`;
  const jsonHeaders = { 'Content-Type': 'application/json' };
  return transport({ repository, token, signal, request }, async client => {
    const findTag = async () => unique(
      (await client.list('/releases', 'release list', releaseMetadata)).filter(row => row.tag === tag),
      'releases with the exact tag',
    );
    const verifyAsset = async asset => {
      if (!asset || asset.size !== bytes.length || !(await client.getAsset(asset)).equals(bytes)) {
        throw failure('existing release asset does not match the signed bytes');
      }
    };
    const requireDraft = async (id, expectedAsset) => {
      const details = await client.metadata(await client.api(`/releases/${id}`), 'release metadata');
      const row = releaseMetadata(details);
      if (row.id !== id || row.tag !== tag || !row.draft) throw failure('release changed before a write; retry after checking the exact tag');
      if (expectedAsset) {
        const current = Array.isArray(details.assets) && unique(details.assets.map(assetMetadata).filter(Boolean), 'signed assets');
        if (!current || current.id !== expectedAsset.id || current.size !== expectedAsset.size) {
          throw failure('signed asset changed before publishing');
        }
      }
    };
    await client.checkPrivate();
    let row = await findTag();
    if (row && !row.draft) {
      await verifyAsset(await signedAsset(client, row.id));
      return { version, published: false };
    }

    // Without server-side immutability GitHub allows adding an asset after another
    // writer publishes the draft between our last check and the upload.
    const immutable = await client.api('/immutable-releases');
    if (immutable.status === 404) { discard(immutable); throw failure('enable immutable releases on the private repository before publishing'); }
    if (immutable.status === 200) {
      const setting = await client.metadata(immutable, 'immutable release check');
      if (setting?.enabled !== true) throw failure('enable immutable releases on the private repository before publishing');
    } else requireStatus(immutable, 'immutable release check', 204);

    if (!row) {
      const created = releaseMetadata(await client.metadata(await client.api('/releases', {
        method: 'POST', headers: jsonHeaders,
        body: JSON.stringify({ tag_name: tag, name: tag, draft: true, prerelease: version.split('+')[0].includes('-') }),
      }), 'create draft', 201));
      row = await findTag();
      if (created.tag !== tag || !created.draft || row?.id !== created.id || !row.draft) throw failure('exact draft could not be confirmed');
    }

    let asset = await signedAsset(client, row.id);
    if (!asset) {
      await client.checkPrivate();
      await requireDraft(row.id);
      // GitHub's documented upload origin is fixed; never use response.upload_url.
      const endpoint = `${UPLOADS}/repos/${client.repo}/releases/${row.id}/assets?name=${ASSET}`;
      const uploaded = assetMetadata(await client.metadata(await client.send(endpoint, {
        method: 'POST', headers: jsonHeaders, body: bytes,
      }), 'upload signed asset', 201));
      asset = await signedAsset(client, row.id);
      if (!uploaded || asset?.id !== uploaded.id) throw failure('uploaded signed asset could not be confirmed');
    }
    await verifyAsset(asset);
    const confirmed = await findTag();
    if (confirmed?.id !== row.id || !confirmed.draft) throw failure('exact draft changed before publishing');
    await client.checkPrivate();
    await requireDraft(row.id, asset);
    const published = releaseMetadata(await client.metadata(await client.api(`/releases/${row.id}`, {
      method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ draft: false }),
    }), 'publish draft'));
    if (published.id !== row.id || published.tag !== tag || published.draft) throw failure('published exact release could not be confirmed');
    return { version, published: true };
  });
}
