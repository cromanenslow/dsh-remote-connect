import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeGithubRepository, publishGithubRelease, readGithubRelease } from '../lib/update-github.js';
import { MAX_RELEASE_WIRE_BYTES, UPDATE_PACKAGE_NAME } from '../lib/update-release.js';

const repository = 'My-Org/My.Repo';
const token = 'github_pat_test_fictional_credential';
const api = 'https://api.github.com/repos/my-org/my.repo';
const upload = 'https://uploads.github.com/repos/my-org/my.repo';
const assetName = 'dsh-cross-sync-signed.json';
const tag = 'v1.3.0';
const signed = (version = '1.3.0') => ({
  manifest: { schema: 1, name: UPDATE_PACKAGE_NAME, version },
  payload: {},
  signature: Buffer.alloc(64, 1).toString('base64'),
});
const wire = value => Buffer.from(JSON.stringify(value));
const json = (data, status = 200, headers) => Response.json(data, { status, headers });
const releaseRow = (id = 21, tagName = tag, draft = false) => ({
  id, tag_name: tagName, draft, upload_url: 'https://wrong.example/asset_upload_url',
});
const assetRow = (value = signed(), id = 42) => ({
  id, name: assetName, state: 'uploaded', size: wire(value).length,
  url: 'https://wrong.example/asset_api_url', browser_download_url: 'https://wrong.example/asset_browser_url',
});
const repoResponse = () => json({ private: true, visibility: 'private', full_name: repository });
const releases = '/releases?per_page=100&page=1';
const assets = '/releases/21/assets?per_page=100&page=1';
const download = '/releases/assets/42';

function mock(router) {
  const calls = [];
  const request = async (url, options) => {
    const parsed = new URL(url);
    const headers = new Headers(options.headers);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(!url.includes(token));
    assert.ok(!options.body?.includes?.(token));
    let route;
    if (url === api || url.startsWith(`${api}/`)) route = url.slice(api.length);
    else if (url.startsWith(`${upload}/`)) route = `upload:${url.slice(upload.length)}`;
    else route = parsed.href;
    if (route.startsWith('https:')) {
      assert.deepEqual([...headers], [['accept', 'application/octet-stream']]);
    } else {
      assert.equal(headers.get('authorization'), `Bearer ${token}`);
      assert.ok(headers.has('x-github-api-version'));
    }
    const call = { route, method: options.method, headers, body: options.body, signal: options.signal };
    calls.push(call);
    const response = await router(call, calls);
    assert.ok(response instanceof Response, `Unexpected ${options.method} request for ${route}`);
    return response;
  };
  return {
    calls,
    read: (extra = {}) => readGithubRelease({ repository, token, installedVersion: '1.2.0', request, ...extra }),
    publish: (extra = {}) => publishGithubRelease({ repository, token, release: signed(), request, ...extra }),
    written: () => calls.filter(row => row.method !== 'GET').map(row => `${row.method} ${row.route}`),
  };
}

function follower(overrides = {}, value = signed()) {
  const routes = {
    '': repoResponse,
    [releases]: () => json([releaseRow()]),
    [assets]: () => json([assetRow(value)]),
    [download]: () => new Response(wire(value)),
    ...overrides,
  };
  return mock(({ route }) => routes[route]?.());
}

function publisher({ initial = [], initialAsset, overrides = {} } = {}) {
  let rows = [...initial];
  let asset = initialAsset;
  let bytes = asset && wire(asset);
  const state = { get rows() { return rows; }, get asset() { return asset; }, get bytes() { return bytes; } };
  const common = {
    'GET ': repoResponse,
    [`GET ${releases}`]: () => json(rows),
    'GET /immutable-releases': () => new Response(null, { status: 204 }),
    'POST /releases': ({ body }) => {
      assert.deepEqual(JSON.parse(body), { tag_name: tag, name: tag, draft: true, prerelease: false });
      rows.push(releaseRow(21, tag, true));
      return json(rows.at(-1), 201);
    },
    [`GET ${assets}`]: () => json(asset ? [assetRow(asset)] : []),
    'GET /releases/21': () => json({ ...rows[0], assets: asset ? [assetRow(asset)] : [] }),
    [`POST upload:/releases/21/assets?name=${assetName}`]: ({ headers, body }) => {
      assert.equal(headers.get('content-type'), 'application/json');
      assert.ok(rows[0].draft);
      bytes = body;
      asset = JSON.parse(body);
      return json(assetRow(asset), 201);
    },
    [`GET ${download}`]: () => new Response(bytes),
    'PATCH /releases/21': ({ body }) => {
      assert.deepEqual(bytes, wire(signed()));
      assert.deepEqual(JSON.parse(body), { draft: false });
      rows[0] = releaseRow();
      return json(rows[0]);
    },
  };
  return mock((call, calls) => {
    const key = `${call.method} ${call.route}`;
    return (overrides[key] ?? common[key])?.(call, state, calls);
  });
}

test('only canonical GitHub owner/repo strings are allowed', () => {
  assert.equal(normalizeGithubRepository(repository), 'my-org/my.repo');
  for (const invalid of [undefined, '.', 'owner/..', 'owner/.', 'a-/b', 'a--b/repo', 'a_b/repo', '/a/b', 'a/b/c',
    'a/b\n', 'a/b?x=1', 'a/b#x', 'a/%2e%2e', 'https://github.com/a/b', 'a@b/r', 'a\\b', 'a/仓库',
    `${'a'.repeat(40)}/b`, `a/${'b'.repeat(101)}`]) {
    assert.throws(() => normalizeGithubRepository(invalid), /expected a GitHub repository/);
  }
});

test('reader picks the highest published exact SemVer and builds its own page and asset URLs', async () => {
  const m = follower({
    [releases]: () => json([releaseRow(31, 'v9.0.0', true), releaseRow(32, 'nightly'), releaseRow(33, 'v1.2.99')], 200,
      { Link: `<https://wrong.example/options?bearer=${token}>; rel="next"` }),
    '/releases?per_page=100&page=2': () => json([releaseRow(), releaseRow(35, 'v1.3.0-rc.1'), releaseRow(36, 'v1.30.0-invalid.01')]),
  });
  assert.deepEqual(await m.read(), { release: signed() });
  assert.deepEqual(m.calls.map(row => row.route), ['', releases, '/releases?per_page=100&page=2', assets, download]);
  assert.equal(m.calls.at(-1).headers.get('accept'), 'application/octet-stream');
});

test('current, missing release or missing signed asset never falls back', async () => {
  const current = follower();
  assert.deepEqual(await current.read({ installedVersion: '1.3.0' }), { release: null });
  assert.equal(current.calls.length, 2);
  const empty = follower({ [releases]: () => json([]) });
  assert.deepEqual(await empty.read(), { release: null });
  const missing = follower({
    [releases]: () => json([releaseRow(24, 'v1.2.9'), releaseRow()]),
    [assets]: () => json([{ ...assetRow(), name: 'unsigned.zip' }]),
  });
  assert.deepEqual(await missing.read(), { release: null, unavailableVersion: '1.3.0' });
  assert.equal(missing.calls.at(-1).route, assets);
  assert.deepEqual(await follower({ [assets]: () => new Response(null, { status: 404 }) }).read(), { release: null, unavailableVersion: '1.3.0' });
  assert.deepEqual(await follower({ [download]: () => new Response(null, { status: 404 }) }).read(), { release: null, unavailableVersion: '1.3.0' });
});

test('rejects ambiguous tags, duplicate assets, unsigned payloads and version mismatch', async () => {
  await assert.rejects(follower({ [releases]: () => json([releaseRow(), releaseRow(22, `${tag}+build`)]) }).read(), /highest version precedence/);
  await assert.rejects(follower({ [assets]: () => json([assetRow(), assetRow(signed(), 43)]) }).read(), /multiple signed assets/);
  await assert.rejects(follower({}, { ...signed(), signature: '' }).read(), /not the signed plugin envelope/);
  await assert.rejects(follower({}, signed('1.3.1')).read(), /not the signed plugin envelope/);
});

test('follower fetches the official CDN redirect without credentials or API headers', async () => {
  for (const host of ['release-assets.githubusercontent.com', 'objects.githubusercontent.com']) {
    const location = `https://${host}/github-production-release-asset/abc?X-Amz-Signature=example`;
    const m = follower({
      [download]: () => new Response(null, { status: 302, headers: { location } }),
      [location]: () => new Response(wire(signed())),
    });
    assert.deepEqual(await m.read(), { release: signed() });
    assert.deepEqual(m.calls.slice(-2).map(row => row.route), [download, location]);
  }
});

test('rejects nonofficial redirects, upload redirects, and redirect chains without leaking URLs', async () => {
  for (const location of [
    'http://objects.githubusercontent.com/asset', '//objects.githubusercontent.com/asset', 'https://evil.example',
    'https://objects.githubusercontent.com.evil.example', 'https://objects.githubusercontent.com:8443/object',
    `https://${token}@objects.githubusercontent.com/asset`, 'https://uploads.github.com/asset',
    `https://objects.githubusercontent.com/object?Authorization=%67${token.slice(1)}`,
  ]) {
    const m = follower({ [download]: () => new Response(null, { status: 302, headers: { location } }) });
    await assert.rejects(m.read(), err => /not an approved/.test(err.message) && !err.message.includes(token));
    assert.equal(m.calls.at(-1).route, download);
  }
  const location = 'https://objects.githubusercontent.com/asset?presigned=private_url';
  const m = follower({
    [download]: () => new Response(null, { status: 302, headers: { location } }),
    [location]: () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
  });
  await assert.rejects(m.read(), err => /HTTP 302/.test(err.message) && !err.message.includes('private_url'));
  assert.equal(m.calls.at(-1).route, location);
  const p = publisher({ overrides: { [`POST upload:/releases/21/assets?name=${assetName}`]: () => new Response(null, {
    status: 307, headers: { location: 'https://evil.example' },
  }) } });
  await assert.rejects(p.publish(), /upload signed asset failed \(HTTP 307\)/);
  assert.equal(p.written().length, 2);
});

test('both roles require the configured private repo and errors omit remote data and token', async () => {
  for (const response of [
    () => json({ private: false, full_name: repository }),
    () => json({ private: true, visibility: 'internal', full_name: repository }),
    () => json({ private: true, full_name: 'another/repo' }),
  ]) {
    const m = follower({ '': response });
    await assert.rejects(m.read(), /repository must be private/);
    await assert.rejects(m.publish(), /repository must be private/);
    assert.deepEqual(m.calls.map(row => row.route), ['', '']);
  }
  await assert.rejects(follower({ '': () => json({ message: token }, 401) }).read(),
    err => /HTTP 401/.test(err.message) && !err.message.includes(token) && !err.cause);
  await assert.rejects(follower().read({ request: () => { throw new Error(token); } }),
    err => /network request failed/.test(err.message) && !err.message.includes(token) && !err.cause);
  await assert.rejects(follower().read({ token: `${token}\r\nInjected-header` }), /a GitHub access token is required/);
});

test('caps asset metadata, advertised wire size, streamed wire size and upload size', async () => {
  const largeMetadata = follower({ [assets]: () => json([{ ...assetRow(), size: MAX_RELEASE_WIRE_BYTES + 1 }]) });
  await assert.rejects(largeMetadata.read(), /exceeds the size limit/);
  assert.equal(largeMetadata.calls.at(-1).route, assets);
  let cancelled = false;
  const stream = () => new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(MAX_RELEASE_WIRE_BYTES + 1)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(follower({ [download]: () => new Response(stream(), {
    headers: { 'Content-Length': String(MAX_RELEASE_WIRE_BYTES + 1) },
  }) }).read(), /exceeds the size limit/);
  assert.ok(cancelled);
  cancelled = false;
  await assert.rejects(follower({ [download]: () => new Response(stream()) }).read(), /exceeds the size limit/);
  assert.ok(cancelled);
  await assert.rejects(follower({ [download]: () => new Response('not-complete') }).read(), /size does not match/);
  const m = follower();
  await assert.rejects(m.publish({ release: { ...signed(), payload: { data: 'x'.repeat(MAX_RELEASE_WIRE_BYTES) } } }), /exceeds the size limit/);
  assert.equal(m.calls.length, 0);
});

test('abort cuts off a stalled fetch or body without exposing the abort reason', async () => {
  const ctl = new AbortController();
  const read = follower().read({ signal: ctl.signal, request: () => new Promise(() => {}) });
  ctl.abort(new Error(token));
  await assert.rejects(read, err => err.name === 'AbortError' && !err.message.includes(token));
  const bodyCtl = new AbortController();
  let bodyStarted;
  const started = new Promise(resolve => { bodyStarted = resolve; });
  let cancelled = false;
  const readingBody = follower({ [download]: () => new Response(new ReadableStream({
    pull() { bodyStarted(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  })) }).read({ signal: bodyCtl.signal });
  await started;
  bodyCtl.abort(new Error(token));
  await assert.rejects(readingBody, err => err.name === 'AbortError' && !err.message.includes(token));
  assert.ok(cancelled);
});

test('transport enforces a deadline even without a caller signal', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const read = follower().read({ request: () => new Promise(() => {}) });
  context.mock.timers.tick(45_001);
  await assert.rejects(read, err => err.name === 'TimeoutError' && /timed out/.test(err.message));
});

test('first publisher creates an exact draft, attaches verified bytes, then publishes; repeats are read-only', async () => {
  const m = publisher();
  assert.deepEqual(await m.publish(), { version: '1.3.0', published: true });
  const writes = ['POST /releases', `POST upload:/releases/21/assets?name=${assetName}`, 'PATCH /releases/21'];
  assert.deepEqual(m.written(), writes);
  assert.deepEqual(await m.publish(), { version: '1.3.0', published: false });
  assert.deepEqual(m.written(), writes);
});

test('publisher resumes a matching draft and refuses altered or missing assets on published tags', async () => {
  const resumable = publisher({ initial: [releaseRow(21, tag, true)], initialAsset: signed() });
  assert.deepEqual(await resumable.publish(), { version: '1.3.0', published: true });
  assert.deepEqual(resumable.written(), ['PATCH /releases/21']);
  for (const [draft, asset] of [[false, undefined], [false, { ...signed(), signature: Buffer.alloc(64, 2).toString('base64') }], [true, signed('1.3.1')]]) {
    const broken = publisher({ initial: [releaseRow(21, tag, draft)], initialAsset: asset });
    await assert.rejects(broken.publish(), /does not match the signed bytes/);
    assert.deepEqual(broken.written(), []);
  }
});

test('publisher requires immutable releases and stops without overwrites on races', async () => {
  const noImmutable = publisher({ overrides: { 'GET /immutable-releases': () => new Response(null, { status: 404 }) } });
  await assert.rejects(noImmutable.publish(), /enable immutable releases/);
  assert.deepEqual(noImmutable.written(), []);
  const race = publisher({ initial: [releaseRow(21, tag, true)], overrides: { 'GET /releases/21': () => json(releaseRow()) } });
  await assert.rejects(race.publish(), /release changed before a write/);
  assert.deepEqual(race.written(), []);
  const publishedConcurrently = publisher({ initial: [releaseRow(21, tag, true)], initialAsset: signed(), overrides: {
    [`GET ${download}`]: (_, state) => { state.rows[0] = releaseRow(); return new Response(state.bytes); },
  } });
  await assert.rejects(publishedConcurrently.publish(), /exact draft changed before publishing/);
  assert.deepEqual(publishedConcurrently.written(), []);
  const assetRemoved = publisher({ initial: [releaseRow(21, tag, true)], initialAsset: signed(), overrides: {
    'GET /releases/21': () => json({ ...releaseRow(21, tag, true), assets: [] }),
  } });
  await assert.rejects(assetRemoved.publish(), /signed asset changed before publishing/);
  assert.deepEqual(assetRemoved.written(), []);
  const duplicate = publisher({ initial: [releaseRow(21, tag, true), releaseRow(22, tag, true)] });
  await assert.rejects(duplicate.publish(), /multiple releases with the exact tag/);
  assert.deepEqual(duplicate.written(), []);
  const conflictingUpload = publisher({ initial: [releaseRow(21, tag, true)], overrides: {
    [`POST upload:/releases/21/assets?name=${assetName}`]: () => json({ message: token }, 422),
  } });
  await assert.rejects(conflictingUpload.publish(), /upload signed asset failed \(HTTP 422\)/);
  assert.deepEqual(conflictingUpload.written(), [`POST upload:/releases/21/assets?name=${assetName}`]);
});
