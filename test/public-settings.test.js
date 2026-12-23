// Node24 VM 单测：在内存 React 替身中渲染 PackageUpdates。
// 合成状态、假 fetch，不加载真实 Web、不读真实设备/配置、不联网。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';

const src = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const requests = [];
let current = null;
const fakeReact = {
  Fragment: 'Fragment',
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const m = current, i = m.i++;
    if (!(i in m.values)) m.values[i] = typeof init === 'function' ? init() : init;
    return [m.values[i], next => { m.values[i] = typeof next === 'function' ? next(m.values[i]) : next; }];
  },
  useRef(init) {
    const m = current, i = m.i++;
    if (!(i in m.values)) m.values[i] = { current: init };
    return m.values[i];
  },
  useReducer(reduce, init) {
    const m = current, i = m.i++;
    if (!(i in m.values)) m.values[i] = init;
    return [m.values[i], action => { m.values[i] = reduce(m.values[i], action); }];
  },
  useEffect() { if (current) current.i++; },
  useId: () => 'public-settings-test',
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
};
let plugin;
const env = {
  window: {
    __ModuleLoader__: { load(def) { plugin = def.factory(() => fakeReact); } },
    addEventListener() {}, removeEventListener() {}, confirm: () => false,
  },
  document: {
    head: { append() {} },
    createElement: () => ({ dataset: {}, remove() {} }),
    addEventListener() {}, removeEventListener() {}, visibilityState: 'visible',
  },
  location: new URL('http://127.0.0.1:3080/'),
  navigator: { clipboard: { writeText: async () => {} } },
  URL, AbortController, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: async (url, options = {}) => {
    requests.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  },
};
const anchor = "const badgeId = 'cross-sync-devices';";
assert.equal(src.split(anchor).length - 1, 1, 'need the single client anchor exposing PackageUpdates in the VM');
vm.runInNewContext(src.replace(anchor, `window.__publicSettingsTest={PackageUpdates};${anchor}`), env);
plugin.apply({
  effect: fn => fn(),
  locale: { register() {}, bind: () => key => (key === 'lang' ? 'zh' : key), subscribe: () => () => {} },
  slots: { inject: (_name, fn) => fn(), register() {} },
  sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ ids: [], byId: {} }) } },
  uiWorkspace: { openSession() {} },
});
const { PackageUpdates } = env.window.__publicSettingsTest;
assert.equal(typeof PackageUpdates, 'function');

function mount(state) {
  const m = { values: [], i: 0 };
  return {
    render() {
      m.i = 0; current = m;
      try { return PackageUpdates({ state, busy: false }); } finally { current = null; }
    },
  };
}
function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out; }
  out.push(node);
  if (typeof node === 'object') for (const child of node.children || []) flatten(child, out);
  return out;
}
const elements = view => flatten(view).filter(x => x && typeof x === 'object');
const optionsOf = select => elements(select).filter(x => x.type === 'option');
const byOptionValue = (view, value) =>
  elements(view).find(x => x.type === 'select' && optionsOf(x).some(o => o.props.value === value));
const modeSelect = view => byOptionValue(view, 'public');
const transportSelect = view => byOptionValue(view, 'github');
const formOf = view => elements(view).find(x => x.type === 'form' && elements(x).includes(modeSelect(view)));
const saveButton = view => elements(formOf(view)).find(x => x.type === 'button' && x.props.type === 'submit');
const inputsOf = view => elements(view).filter(x => x.type === 'input');
function chooseRole(m, value) { modeSelect(m.render()).props.onChange({ target: { value } }); return m.render(); }
function choosePublic(m) {
  let view = m.render();
  if (modeSelect(view).props.value === 'public') view = chooseRole(m, 'off');
  return chooseRole(m, 'public');
}
async function submitForm(m) {
  const form = formOf(m.render());
  assert.ok(form, 'settings form should exist');
  const before = requests.length;
  form.props.onSubmit({ preventDefault() {} });
  await flush(); await flush();
  assert.equal(requests.length, before + 1, 'form should submit exactly one config request');
  return requests.at(-1);
}
function assertSourceLinkSafe(view) {
  const link = elements(view).find(x => x.type === 'a' && String(x.props.href || '').includes('github.com'));
  assert.ok(link, 'source link should exist');
  assert.equal(link.props.href, 'https://github.com/cromanenslow/dsh-remote-connect');
  assert.equal(link.props.target, '_blank');
  assert.equal(link.props.rel, 'noopener noreferrer');
}

const PUB_REPO = 'synthetic-public-owner/synthetic-public-repo';
const PUB_KEY = 'SYNTHETIC-PUBLIC-SIGNER-KEY';
const PRIV_REPO = 'synthetic-private-owner/synthetic-private-repo';
const PRIV_KEY = 'SYNTHETIC-PRIVATE-FOLLOW-KEY';
const PRIV_PEER = 'synthetic-private-peer';
const OWN_KEY = 'SYNTHETIC-OWN-PUBLISH-KEY';
const stateOf = (config, update, peers = []) => ({ config: { packageUpdates: config }, packageUpdates: update, peers });
const scenario = (name, config, update, extra = {}) => ({ name, state: stateOf(config, update, extra.peers), ...extra });

const scenarios = [
  scenario('off', { mode: 'off', transport: 'peer', repository: '', sourcePeerId: '', publicKey: '' },
    { phase: 'idle', version: '1.2.3' }),
  scenario('private-github-follow', { mode: 'follow', transport: 'github', repository: PRIV_REPO, sourcePeerId: '', publicKey: PRIV_KEY },
    { phase: 'current', version: '1.2.3', githubCredentialConfigured: true }, { secrets: [PRIV_REPO, PRIV_KEY] }),
  scenario('private-peer-follow', { mode: 'follow', transport: 'peer', repository: '', sourcePeerId: PRIV_PEER, publicKey: PRIV_KEY },
    { phase: 'current', version: '1.2.3' },
    { peers: [{ id: PRIV_PEER, deviceId: 'synthetic-device', enabled: true, name: 'Synthetic Publisher' }], secrets: [PRIV_PEER, PRIV_KEY, 'Synthetic Publisher'] }),
  scenario('private-github-publish', { mode: 'publish', transport: 'github', repository: PRIV_REPO, sourcePeerId: '', publicKey: '' },
    { phase: 'published', version: '1.2.3', githubCredentialConfigured: true, publicKey: OWN_KEY, fingerprint: 'sha256:synthetic' },
    { secrets: [PRIV_REPO], formSecrets: [PRIV_REPO, OWN_KEY] }),
  scenario('already-public', { mode: 'follow', transport: 'github-public', repository: PUB_REPO, sourcePeerId: '', publicKey: PUB_KEY },
    { phase: 'current', version: '1.2.3', fingerprint: 'sha256:synthetic-public' }, { secrets: [PUB_REPO, PUB_KEY] }),
  scenario('paused-private-publish', { mode: 'publish', transport: 'github', repository: PRIV_REPO, sourcePeerId: '', publicKey: '' },
    { phase: 'paused', version: '1.2.3', githubCredentialConfigured: true }, { secrets: [PRIV_REPO] }),
];

test('关闭、私有、公开与暂停设置下选择公开版均免填输入且固定提交公开渠道', async () => {
  for (const { name, state, secrets = [], formSecrets = secrets } of scenarios) {
    requests.length = 0;
    const m = mount(state);
    const initial = m.render();
    assertSourceLinkSafe(initial);
    const role = modeSelect(initial);
    assert.ok(role, `${name}: role select should exist`);
    assert.deepEqual(optionsOf(role).map(o => o.props.value), ['off', 'public', 'publish', 'follow'], name);
    assert.ok(flatten(optionsOf(role).find(o => o.props.value === 'public')).includes('跟随 GitHub 公开版（无需令牌）'), name);
    if (state.packageUpdates.phase === 'paused')
      assert.ok(flatten(initial).filter(x => typeof x === 'string').join(' ').includes('旧发布设置已暂停'), name);

    const view = choosePublic(m);
    assert.equal(modeSelect(view).props.value, 'public', name);
    assert.deepEqual(inputsOf(view), [], `${name}: public selection needs no text/token/key input`);
    const rendered = JSON.stringify(view);
    for (const secret of secrets) assert.ok(!rendered.includes(secret), `${name}: rendered tree leaks ${secret}`);
    const formRendered = JSON.stringify(formOf(view));
    for (const secret of formSecrets) assert.ok(!formRendered.includes(secret), `${name}: form leaks ${secret}`);
    assert.equal(saveButton(view).props.disabled, false, `${name}: public selection should be saveable without filling inputs`);

    const sent = await submitForm(m);
    assert.equal(sent.url, './api/plugins/dsh-cross-sync/config', name);
    assert.deepEqual(sent.body, { packageUpdates: { mode: 'follow', transport: 'github-public' } }, name);
    assert.deepEqual(Object.keys(sent.body.packageUpdates).sort(), ['mode', 'transport'], name);
  }
});

test('公开状态切到关闭及切回私有 GitHub 不预填公开公钥或公开仓库', async () => {
  const pubState = () => stateOf(
    { mode: 'follow', transport: 'github-public', repository: PUB_REPO, sourcePeerId: '', publicKey: PUB_KEY },
    { phase: 'current', version: '1.2.3', fingerprint: 'sha256:synthetic-public' },
    [{ id: 'synthetic-peer', deviceId: 'synthetic-device', enabled: true, name: 'Synthetic Publisher' }]);

  const m = mount(pubState());
  assert.equal(modeSelect(m.render()).props.value, 'public');
  assert.deepEqual(inputsOf(m.render()), []);
  let view = chooseRole(m, 'off');
  assert.equal(modeSelect(view).props.value, 'off');
  assert.deepEqual(inputsOf(view), [], 'off selection shows no key input');

  view = chooseRole(m, 'follow');
  assert.equal(transportSelect(view).props.value, 'peer');
  const peerSelect = elements(view).find(x => x.type === 'select' && optionsOf(x).some(o => o.props.value === ''));
  assert.equal(peerSelect.props.value, '');
  const keyInput = view2 => elements(view2).find(x => x.type === 'input' && x.props.autoComplete === 'off');
  assert.equal(keyInput(view).props.value, '', 'private peer follow must not prefill the public signer key');
  assert.notEqual(keyInput(view).props.value, PUB_KEY);

  transportSelect(view).props.onChange({ target: { value: 'github' } });
  view = m.render();
  const repoInput = elements(view).find(x => x.type === 'input' && x.props.placeholder === 'owner/dsh-cross-sync');
  assert.equal(repoInput.props.value, '', 'private GitHub must not prefill the public repository');
  assert.notEqual(repoInput.props.value, PUB_REPO);
  assert.equal(keyInput(view).props.value, '', 'private GitHub must not prefill the public signer key');
  assert.equal(saveButton(view).props.disabled, true, 'empty private GitHub draft still requires filling');

  const offMount = mount(pubState());
  chooseRole(offMount, 'off');
  const sent = await submitForm(offMount);
  assert.equal(sent.body.packageUpdates.mode, 'off');
  assert.equal(sent.body.packageUpdates.repository, '');
  assert.equal(sent.body.packageUpdates.publicKey, '');
  assert.notEqual(sent.body.packageUpdates.publicKey, PUB_KEY);
});
