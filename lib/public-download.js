import { normalizeGithubRepository } from './update-github.js';

// Anonymous download of the latest stable GitHub release assets.
// No token, no cookie, manual redirects, and a hard size/deadline bound on
// every response body. Presigned CDN URLs are never logged or put in errors.
const API_HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
const ASSET_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const ALLOWED_ASSETS = new Map([
  ['dsh-remote-signed.json', 512 * 1024],
  ['dsh-cross-sync.zip', 32 * 1024 * 1024],
]);
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECT_LENGTH = 8192;

const failure = detail => new Error(`GitHub public download: ${detail}`);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function abortError(timedOut) {
  const error = failure(timedOut ? 'request timed out' : 'request cancelled');
  error.name = timedOut ? 'TimeoutError' : 'AbortError';
  return error;
}

// Fire-and-forget body cancellation: a body (or its cancel) that never
// settles must not block abort/timeout handling.
function discard(response) {
  try {
    const body = response?.body;
    if (body && typeof body.cancel === 'function' && !body.locked) {
      const pending = body.cancel();
      if (pending?.catch) pending.catch(() => {});
    }
  } catch { /* Best effort only. */ }
}

function headerValue(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    try { return headers.get(name); } catch { return null; }
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value ?? null;
  }
  return null;
}

// One deadline per operation (metadata fetch, or one asset download).
// `wait` races the injected request/reader against the deadline, so a
// `request` implementation that ignores the AbortSignal still settles
// promptly on caller abort or timeout.
function createDeadline(externalSignal, timeoutMs) {
  const controller = new AbortController();
  const signal = controller.signal;
  const timer = setTimeout(() => controller.abort(abortError(true)), timeoutMs);
  const onExternalAbort = () => controller.abort(abortError(false));
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });

  async function wait(operation) {
    signal.throwIfAborted();
    let onAbort;
    try {
      return await Promise.race([
        new Promise((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
        operation(),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  function cleanup() {
    clearTimeout(timer);
    try { externalSignal?.removeEventListener?.('abort', onExternalAbort); } catch { /* Ignore. */ }
  }

  return { signal, wait, cleanup };
}

async function send(deadline, request, url, headers) {
  try {
    return await deadline.wait(async () => {
      const response = await request(url, {
        method: 'GET', redirect: 'manual', credentials: 'omit', signal: deadline.signal, headers,
      });
      if (deadline.signal.aborted) discard(response);
      deadline.signal.throwIfAborted();
      if (!isRecord(response) || !Number.isInteger(response.status)) {
        discard(response);
        throw failure('network request failed');
      }
      return response;
    });
  } catch {
    deadline.signal.throwIfAborted();
    // Fetch failures can embed the request (or a presigned URL) in their
    // cause/message; surface only a generic failure.
    throw failure('network request failed');
  }
}

function requireStatus(response, what, status = 200) {
  if (response.status === status) return;
  discard(response);
  throw failure(`${what} failed (HTTP ${Number.isInteger(response.status) ? response.status : 'unknown'})`);
}

async function readBytes(response, deadline, limit, expectedSize, what) {
  const length = headerValue(response, 'content-length');
  if (length !== null && length !== undefined) {
    if (!/^\d+$/.test(String(length))) {
      discard(response);
      throw failure(`${what} has an invalid content-length`);
    }
    const declared = Number(length);
    if (declared > limit) {
      discard(response);
      throw failure(`${what} exceeds the size limit`);
    }
    if (expectedSize !== null && declared !== expectedSize) {
      discard(response);
      throw failure(`${what} size does not match release metadata`);
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let size = 0;
    let done = false;
    try {
      for (;;) {
        let step;
        try { step = await deadline.wait(() => reader.read()); }
        catch {
          deadline.signal.throwIfAborted();
          throw failure(`${what} could not be read`);
        }
        if (step.done) { done = true; break; }
        size += step.value.byteLength;
        if (size > limit) throw failure(`${what} exceeds the size limit`);
        if (step.value.byteLength) chunks.push(step.value);
      }
    } finally {
      if (!done) {
        try {
          const pending = reader.cancel?.();
          if (pending?.catch) pending.catch(() => {});
        } catch { /* Best effort only. */ }
      }
      try { reader.releaseLock?.(); } catch { /* Best effort only. */ }
    }
    if (expectedSize !== null && size !== expectedSize) {
      throw failure(`${what} size does not match release metadata`);
    }
    return Buffer.concat(chunks, size);
  }

  if (typeof response.arrayBuffer === 'function') {
    let buffer;
    try { buffer = await deadline.wait(() => response.arrayBuffer()); }
    catch {
      deadline.signal.throwIfAborted();
      throw failure(`${what} could not be read`);
    }
    const bytes = Buffer.from(buffer);
    if (bytes.length > limit) throw failure(`${what} exceeds the size limit`);
    if (expectedSize !== null && bytes.length !== expectedSize) {
      throw failure(`${what} size does not match release metadata`);
    }
    return bytes;
  }

  throw failure(`${what} has no response body`);
}

function parseJSON(bytes, what) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw failure(`${what} is not valid JSON`); }
}

function parseTag(tag) {
  const match = typeof tag === 'string' ? TAG.exec(tag) : null;
  if (!match || match[0] !== tag) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(part => Number.isSafeInteger(part)) ? match[0].slice(1) : null;
}

function validateRelease(value) {
  if (!isRecord(value)) throw failure('release metadata is invalid');
  if (value.draft !== false || value.prerelease !== false) {
    throw failure('latest release is not a published stable release');
  }
  const version = parseTag(value.tag_name);
  if (!version) throw failure('release tag is not an exact vX.Y.Z version');
  if (!Array.isArray(value.assets)) throw failure('release metadata is invalid');
  // Snapshot only the fields download selection needs.
  const assets = value.assets.map(asset => (isRecord(asset)
    ? { name: asset.name, size: asset.size, state: asset.state }
    : null));
  return { version, tag: value.tag_name, assets };
}

// Any '@' in the authority means userinfo credentials, which are forbidden.
function hasUserinfo(location) {
  const authorityStart = location.indexOf('://') + 3;
  const authorityEnd = location.indexOf('/', authorityStart);
  const authority = location.slice(authorityStart, authorityEnd === -1 ? undefined : authorityEnd);
  return authority.includes('@');
}

function validateRedirect(location) {
  if (typeof location === 'string' && location.length > 0 && location.length <= MAX_REDIRECT_LENGTH
    && /^https:\/\//i.test(location) && !/[\x00-\x20\x7f\\#]/.test(location)) {
    try {
      const url = new URL(location);
      if (url.protocol === 'https:' && ASSET_HOSTS.has(url.hostname.toLowerCase())
        && !url.username && !hasUserinfo(location) && url.port === '' && url.hash === '') {
        return url.href;
      }
    } catch { /* Fall through to the generic failure below. */ }
  }
  throw failure('asset redirect is not an approved GitHub HTTPS URL');
}

function checkSizeOption(value, what) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) throw failure(`${what} is invalid`);
  return value;
}

function selectAsset(assets, name, maxBytesOrOptions, expectedBytesArg) {
  const cap = ALLOWED_ASSETS.get(name);
  if (cap === undefined) throw failure('asset name is not allowed');

  let maxBytes = maxBytesOrOptions;
  let expectedBytes = expectedBytesArg;
  if (isRecord(maxBytesOrOptions)) {
    maxBytes = maxBytesOrOptions.maxBytes;
    expectedBytes = expectedBytesArg === undefined ? maxBytesOrOptions.expectedBytes : expectedBytesArg;
  }
  maxBytes = checkSizeOption(maxBytes, 'maxBytes');
  if (maxBytes !== undefined && maxBytes === 0) throw failure('maxBytes is invalid');
  expectedBytes = checkSizeOption(expectedBytes, 'expectedBytes');

  const uploaded = assets.filter(asset => asset?.name === name && asset?.state === 'uploaded');
  if (uploaded.length !== 1) {
    throw failure(uploaded.length === 0
      ? 'asset is not available in the latest release'
      : 'multiple uploaded assets match the requested name');
  }
  const asset = uploaded[0];
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw failure('asset metadata is invalid');
  }
  if (expectedBytes !== undefined && expectedBytes !== asset.size) {
    throw failure('asset size does not match release metadata');
  }
  const effectiveMax = Math.min(maxBytes ?? cap, cap);
  if (asset.size > effectiveMax) throw failure('asset exceeds the size limit');
  return { expectedSize: asset.size, effectiveMax };
}

/**
 * Fetch the latest stable (non-draft, non-prerelease) release metadata for a
 * public `owner/repo` repository, anonymously.
 *
 * Returns `{ version, download }` where `version` is the exact `X.Y.Z` from
 * the `vX.Y.Z` tag and `download(name[, maxBytes[, expectedBytes]])` (or
 * `download(name, { maxBytes, expectedBytes })`) resolves to the asset bytes
 * as a Buffer. Only `dsh-remote-signed.json` (512 KiB) and
 * `dsh-cross-sync.zip` (32 MiB) may be downloaded, the downloaded length must
 * equal the release metadata size, and at most one redirect to a GitHub
 * asset CDN host is followed.
 */
export async function latestPublicRelease({ repository, signal, request = globalThis.fetch } = {}) {
  const repo = normalizeGithubRepository(repository);
  if (typeof request !== 'function') throw failure('a fetch-compatible request function is required');

  const deadline = createDeadline(signal, METADATA_TIMEOUT_MS);
  try {
    const response = await send(deadline, request, `https://api.github.com/repos/${repo}/releases/latest`, API_HEADERS);
    requireStatus(response, 'latest release metadata');
    const bytes = await readBytes(response, deadline, MAX_METADATA_BYTES, null, 'release metadata');
    const { version, tag, assets } = validateRelease(parseJSON(bytes, 'release metadata'));
    const headers = { Accept: 'application/octet-stream' };

    async function download(name, maxBytesOrOptions, expectedBytesArg) {
      const { expectedSize, effectiveMax } = selectAsset(assets, name, maxBytesOrOptions, expectedBytesArg);
      const downloadDeadline = createDeadline(signal, DOWNLOAD_TIMEOUT_MS);
      try {
        // Fixed GitHub download URL built from validated parts only; the
        // metadata's own URLs are never used.
        const url = `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`;
        let response = await send(downloadDeadline, request, url, headers);
        if (response.status === 302) {
          const location = headerValue(response, 'location');
          discard(response);
          const signedUrl = validateRedirect(location);
          response = await send(downloadDeadline, request, signedUrl, headers);
        }
        requireStatus(response, 'public asset download');
        return await readBytes(response, downloadDeadline, effectiveMax, expectedSize, 'public asset');
      } finally {
        downloadDeadline.cleanup();
      }
    }

    return { version, download };
  } finally {
    deadline.cleanup();
  }
}
