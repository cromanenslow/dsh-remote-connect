import test from 'node:test';
import assert from 'node:assert/strict';
import { latestPublicRelease } from '../lib/public-download.js';

// Every request below is a fake: this suite never touches the network.
const REPO_INPUT = 'OctoCat/Hello-World';
const REPO = 'octocat/hello-world';
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const SIGNED_URL = 'https://release-assets.githubusercontent.com/abc123/file?sig=secret-token-value';
const SIGNED_JSON = Buffer.from('{"ok":true}');
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3]);

function headersFrom(map) {
  const entries = new Map(Object.entries(map).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return { get: name => entries.get(String(name).toLowerCase()) ?? null };
}

function streamResponse(status, bytes, extraHeaders = {}) {
  return {
    status,
    headers: headersFrom({ 'content-length': String(bytes.length), ...extraHeaders }),
    body: new ReadableStream({
      start(controller) {
        if (bytes.length) controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    }),
  };
}

function jsonResponse(status, value) {
  return streamResponse(status, Buffer.from(JSON.stringify(value)));
}

function redirectResponse(status, location) {
  return {
    status,
    headers: headersFrom(location ? { location } : {}),
    body: new ReadableStream({ start(controller) { controller.close(); } }),
  };
}

function defaultAssets() {
  return [
    { name: 'dsh-remote-signed.json', size: SIGNED_JSON.length, state: 'uploaded' },
    // The metadata URL must be ignored; downloads use the fixed GitHub URL.
    { name: 'dsh-cross-sync.zip', size: ZIP_BYTES.length, state: 'uploaded', url: 'https://evil.example.com/steal' },
    { name: 'other.txt', size: 3, state: 'uploaded' },
  ];
}

function releaseFixture(overrides = {}) {
  return { tag_name: 'v1.2.3', draft: false, prerelease: false, assets: defaultAssets(), ...overrides };
}

function assetBytesFor(url) {
  return url.endsWith('dsh-cross-sync.zip') ? ZIP_BYTES : SIGNED_JSON;
}

function standardSetup({ release = releaseFixture(), redirectTo = SIGNED_URL, direct = false, metadataResponder, assetResponder } = {}) {
  const calls = [];
  let pendingAssetName = '';
  const request = async (url, init) => {
    const target = String(url);
    calls.push({ url: target, init });
    if (target === API_LATEST) return metadataResponder ? metadataResponder() : jsonResponse(200, release);
    if (target.startsWith(`https://github.com/${REPO}/releases/download/`)) {
      pendingAssetName = target.split('/').pop();
      if (assetResponder) return assetResponder(target);
      return direct ? streamResponse(200, assetBytesFor(target)) : redirectResponse(302, redirectTo);
    }
    if (target === redirectTo) return assetResponder ? assetResponder(target) : streamResponse(200, assetBytesFor(pendingAssetName));
    return streamResponse(404, Buffer.alloc(0));
  };
  return { calls, request };
}

function assertCleanInit(init) {
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.credentials, 'omit');
  assert.ok(init.signal instanceof AbortSignal);
  const headerNames = Object.keys(init.headers).map(name => name.toLowerCase());
  assert.ok(!headerNames.includes('authorization'), 'no Authorization header may be sent');
  assert.ok(!headerNames.includes('cookie'), 'no Cookie header may be sent');
}

test('returns version from the latest stable release and sends an anonymous API request', async () => {
  const { calls, request } = standardSetup();
  const release = await latestPublicRelease({ repository: REPO_INPUT, request });
  assert.deepEqual(Object.keys(release).sort(), ['download', 'version']);
  assert.equal(release.version, '1.2.3');
  assert.equal(typeof release.download, 'function');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_LATEST);
  assertCleanInit(calls[0].init);
  assert.equal(calls[0].init.headers.Accept, 'application/vnd.github+json');
});

test('rejects an invalid repository before any request', async () => {
  const { calls, request } = standardSetup();
  await assert.rejects(latestPublicRelease({ repository: 'not-a-repo', request }), /owner\/repo/);
  assert.equal(calls.length, 0);
});

test('accepts the exact v0.0.0 tag', async () => {
  const { request } = standardSetup({ release: releaseFixture({ tag_name: 'v0.0.0' }) });
  const release = await latestPublicRelease({ repository: REPO, request });
  assert.equal(release.version, '0.0.0');
});

for (const tag of ['1.2.3', 'v1.2', 'v1.2.3.4', 'v01.2.3', 'v1.02.3', 'v1.2.03', 'v1.2.3-beta', 'v1.2.3+build', 'V1.2.3', 'v1.2.x', 'v9007199254740993.0.0']) {
  test(`rejects inexact tag ${tag}`, async () => {
    const { request } = standardSetup({ release: releaseFixture({ tag_name: tag }) });
    await assert.rejects(latestPublicRelease({ repository: REPO, request }), /exact vX\.Y\.Z/);
  });
}

test('requires HTTP 200 for release metadata', async () => {
  const { calls, request } = standardSetup({ metadataResponder: () => jsonResponse(404, { message: 'Not Found' }) });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /failed \(HTTP 404\)/);
  assert.equal(calls.length, 1);
});

test('does not follow redirects for release metadata', async () => {
  const { calls, request } = standardSetup({ metadataResponder: () => redirectResponse(302, SIGNED_URL) });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /failed \(HTTP 302\)/);
  assert.equal(calls.length, 1);
});

test('rejects non-JSON release metadata', async () => {
  const { request } = standardSetup({ metadataResponder: () => streamResponse(200, Buffer.from('not json')) });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /not valid JSON/);
});

test('rejects release metadata whose content-length exceeds the metadata limit', async () => {
  const oversize = String(2 * 1024 * 1024 + 1);
  const { request } = standardSetup({
    metadataResponder: () => streamResponse(200, Buffer.from('{}'), { 'content-length': oversize }),
  });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /exceeds the size limit/);
});

test('rejects a draft latest release', async () => {
  const { request } = standardSetup({ release: releaseFixture({ draft: true }) });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /published stable/);
});

test('rejects a prerelease latest release', async () => {
  const { request } = standardSetup({ release: releaseFixture({ prerelease: true }) });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /published stable/);
});

test('rejects release metadata without an assets array', async () => {
  const { request } = standardSetup({ release: releaseFixture({ assets: {} }) });
  await assert.rejects(latestPublicRelease({ repository: REPO, request }), /metadata is invalid/);
});

test('downloads through exactly one approved redirect using the fixed GitHub URL', async () => {
  const { calls, request } = standardSetup();
  const release = await latestPublicRelease({ repository: REPO_INPUT, request });
  const buffer = await release.download('dsh-remote-signed.json');
  assert.ok(Buffer.isBuffer(buffer));
  assert.deepEqual(buffer, SIGNED_JSON);
  assert.deepEqual(calls.map(call => call.url), [
    API_LATEST,
    `https://github.com/${REPO}/releases/download/v1.2.3/dsh-remote-signed.json`,
    SIGNED_URL,
  ]);
  for (const call of calls) assertCleanInit(call.init);
});

test('downloads the zip through the objects host and ignores metadata asset URLs', async () => {
  const objectsUrl = 'https://objects.githubusercontent.com/xyz/file?sig=another-secret';
  const { calls, request } = standardSetup({ redirectTo: objectsUrl });
  const release = await latestPublicRelease({ repository: REPO, request });
  const buffer = await release.download('dsh-cross-sync.zip');
  assert.deepEqual(buffer, ZIP_BYTES);
  assert.equal(calls[1].url, `https://github.com/${REPO}/releases/download/v1.2.3/dsh-cross-sync.zip`);
  assert.equal(calls[2].url, objectsUrl);
});

test('accepts an options-object download call', async () => {
  const { request } = standardSetup();
  const release = await latestPublicRelease({ repository: REPO, request });
  const buffer = await release.download('dsh-cross-sync.zip', { maxBytes: 1024, expectedBytes: ZIP_BYTES.length });
  assert.deepEqual(buffer, ZIP_BYTES);
});

test('accepts a direct 200 asset response without any redirect', async () => {
  const { calls, request } = standardSetup({ direct: true });
  const release = await latestPublicRelease({ repository: REPO, request });
  assert.deepEqual(await release.download('dsh-cross-sync.zip'), ZIP_BYTES);
  assert.equal(calls.length, 2);
});

test('accepts a response double exposing only arrayBuffer', async () => {
  const { request } = standardSetup({
    assetResponder: () => ({
      status: 200,
      headers: headersFrom({ 'content-length': String(ZIP_BYTES.length) }),
      body: null,
      arrayBuffer: async () => new Uint8Array(ZIP_BYTES).buffer,
    }),
  });
  const release = await latestPublicRelease({ repository: REPO, request });
  assert.deepEqual(await release.download('dsh-cross-sync.zip'), ZIP_BYTES);
});

for (const name of ['other.txt', 'Dsh-cross-sync.zip', '../dsh-cross-sync.zip', 'dsh-cross-sync.zip/extra', '']) {
  test(`rejects disallowed asset name ${JSON.stringify(name)} before downloading`, async () => {
    const { calls, request } = standardSetup();
    const release = await latestPublicRelease({ repository: REPO, request });
    await assert.rejects(release.download(name), /not allowed/);
    assert.equal(calls.length, 1);
  });
}

test('rejects when the asset is absent from release metadata', async () => {
  const assets = defaultAssets().filter(asset => asset.name !== 'dsh-cross-sync.zip');
  const { calls, request } = standardSetup({ release: releaseFixture({ assets }) });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-cross-sync.zip'), /not available/);
  assert.equal(calls.length, 1);
});

test('rejects when the only matching asset is not uploaded', async () => {
  const assets = defaultAssets().map(asset => (asset.name === 'dsh-cross-sync.zip' ? { ...asset, state: 'failed' } : asset));
  const { calls, request } = standardSetup({ release: releaseFixture({ assets }) });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-cross-sync.zip'), /not available/);
  assert.equal(calls.length, 1);
});

test('rejects duplicate uploaded assets with the requested name', async () => {
  const assets = [...defaultAssets(), { name: 'dsh-cross-sync.zip', size: ZIP_BYTES.length, state: 'uploaded' }];
  const { calls, request } = standardSetup({ release: releaseFixture({ assets }) });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-cross-sync.zip'), /multiple uploaded/);
  assert.equal(calls.length, 1);
});

test('rejects an expectedBytes that differs from metadata before downloading', async () => {
  const { calls, request } = standardSetup();
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json', 1024, 999), /does not match/);
  assert.equal(calls.length, 1);
});

test('rejects when maxBytes is smaller than the metadata size before downloading', async () => {
  const { calls, request } = standardSetup();
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json', SIGNED_JSON.length - 1), /exceeds the size limit/);
  assert.equal(calls.length, 1);
});

for (const [name, size] of [['dsh-remote-signed.json', 512 * 1024 + 1], ['dsh-cross-sync.zip', 32 * 1024 * 1024 + 1]]) {
  test(`enforces the per-file cap for ${name} regardless of maxBytes`, async () => {
    const assets = [{ name, size, state: 'uploaded' }];
    const { calls, request } = standardSetup({ release: releaseFixture({ assets }) });
    const release = await latestPublicRelease({ repository: REPO, request });
    await assert.rejects(release.download(name, 64 * 1024 * 1024), /exceeds the size limit/);
    assert.equal(calls.length, 1);
  });
}

test('rejects downloaded bytes shorter than the metadata size', async () => {
  const { request } = standardSetup({ assetResponder: url => (url === SIGNED_URL ? streamResponse(200, Buffer.from('x')) : redirectResponse(302, SIGNED_URL)) });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), /does not match/);
});

test('rejects a body that grows past the limit while streaming', async () => {
  const lyingBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(Buffer.alloc(SIGNED_JSON.length + 5, 0x61)));
      controller.close();
    },
  });
  const { request } = standardSetup({
    direct: true,
    assetResponder: () => ({ status: 200, headers: headersFrom({}), body: lyingBody }),
  });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json', SIGNED_JSON.length, SIGNED_JSON.length), /exceeds the size limit/);
});

test('rejects an asset content-length above the limit before reading the body', async () => {
  const { request } = standardSetup({
    assetResponder: () => streamResponse(200, Buffer.from('x'), { 'content-length': '999999' }),
  });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), /exceeds the size limit/);
});

test('rejects a second redirect instead of following it', async () => {
  const secondUrl = 'https://release-assets.githubusercontent.com/other?sig=two';
  const { calls, request } = standardSetup({
    assetResponder: url => (url === SIGNED_URL ? redirectResponse(302, secondUrl) : redirectResponse(302, SIGNED_URL)),
  });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), /failed \(HTTP 302\)/);
  assert.equal(calls.length, 3);
});

test('rejects a non-302 redirect from the fixed download URL', async () => {
  const { calls, request } = standardSetup({ assetResponder: () => redirectResponse(301, SIGNED_URL) });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), /failed \(HTTP 301\)/);
  assert.equal(calls.length, 2);
});

test('never leaks the signed URL into errors', async () => {
  const { request } = standardSetup({
    assetResponder: url => (url === SIGNED_URL ? streamResponse(404, Buffer.alloc(0)) : redirectResponse(302, SIGNED_URL)),
  });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), error => {
    assert.ok(!error.message.includes('secret-token-value'));
    assert.ok(!error.message.includes('release-assets.githubusercontent.com'));
    return /failed \(HTTP 404\)/.test(error.message);
  });
});

test('sanitizes request failures that embed the signed URL', async () => {
  const { request } = standardSetup({
    assetResponder: url => {
      if (url === SIGNED_URL) throw new Error(`boom at ${url}`);
      return redirectResponse(302, SIGNED_URL);
    },
  });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), error => {
    assert.ok(!error.message.includes('secret-token-value'));
    return /network request failed/.test(error.message);
  });
});

const BAD_REDIRECTS = [
  'http://release-assets.githubusercontent.com/x?sig=1',
  'https://evil.example.com/x?sig=1',
  'https://release-assets.githubusercontent.com:8443/x?sig=1',
  'https://user:' + 'sec' + 'ret@release-assets.githubusercontent.com/x?sig=1',
  'https://@release-assets.githubusercontent.com/x?sig=1',
  'https://release-assets.githubusercontent.com/x?sig=1#fragment',
  'https://release-assets.githubusercontent.com/x?sig=1#',
  '/relative/path',
  '//release-assets.githubusercontent.com/x?sig=1',
  'https://release-assets.githubusercontent.com\\evil?sig=1',
  '',
];
for (const [index, location] of BAD_REDIRECTS.entries()) {
  test(`rejects unapproved asset redirect #${index} without requesting it`, async () => {
    const { calls, request } = standardSetup({ redirectTo: location });
    const release = await latestPublicRelease({ repository: REPO, request });
    await assert.rejects(release.download('dsh-remote-signed.json'), /not an approved/);
    assert.equal(calls.length, 2);
  });
}

test('rejects an asset redirect with no location header', async () => {
  const { calls, request } = standardSetup({ redirectTo: '' });
  const release = await latestPublicRelease({ repository: REPO, request });
  await assert.rejects(release.download('dsh-remote-signed.json'), /not an approved/);
  assert.equal(calls.length, 2);
});

test('rejects immediately when the caller signal is already aborted', async () => {
  const { calls, request } = standardSetup();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    latestPublicRelease({ repository: REPO, signal: controller.signal, request }),
    error => error.name === 'AbortError',
  );
  assert.equal(calls.length, 0);
});

test('aborts a metadata request that ignores the AbortSignal', async () => {
  const controller = new AbortController();
  let calls = 0;
  const request = () => { calls += 1; return new Promise(() => {}); };
  const pending = latestPublicRelease({ repository: REPO, signal: controller.signal, request });
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError' && /cancelled/.test(error.message));
  assert.equal(calls, 1);
});

test('aborts an asset request that ignores the AbortSignal', async () => {
  const controller = new AbortController();
  const request = async url => {
    if (String(url) === API_LATEST) return jsonResponse(200, releaseFixture());
    return new Promise(() => {});
  };
  const release = await latestPublicRelease({ repository: REPO, signal: controller.signal, request });
  const pending = release.download('dsh-cross-sync.zip');
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
});

test('aborts a body read that never settles and whose cancel never settles', async () => {
  const controller = new AbortController();
  const stuckBody = {
    locked: false,
    getReader: () => ({
      read: () => new Promise(() => {}),
      cancel: () => new Promise(() => {}),
      releaseLock: () => {},
    }),
  };
  const { request } = standardSetup({
    assetResponder: () => ({
      status: 200,
      headers: headersFrom({ 'content-length': String(SIGNED_JSON.length) }),
      body: stuckBody,
    }),
  });
  const release = await latestPublicRelease({ repository: REPO, signal: controller.signal, request });
  const pending = release.download('dsh-remote-signed.json');
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
});

test('times out a metadata request that ignores the AbortSignal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const request = () => new Promise(() => {});
    const pending = latestPublicRelease({ repository: REPO, request });
    t.mock.timers.tick(30_000);
    await assert.rejects(pending, error => error.name === 'TimeoutError' && /timed out/.test(error.message));
  } finally {
    t.mock.timers.reset();
  }
});
