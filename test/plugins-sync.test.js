import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPluginSelection, collectPluginSelection, MAX_PLUGIN_SELECTION } from '../lib/plugins-sync.js';

const version = '1.2.3';
const officialVersion = '0.2.3-alpha.3';
const badge = '@deepseek-ai/dsh-experimental-badge-skill-bundle';

function registry(name, details = {}) {
  return { name, version, enabled: false, installed: true, availability: 'profile', official: false, update: 'registry',
    rows: [{ rowId: name.split('/').at(-1), moduleName: name }], overrides: [], ...details };
}

function shipped(name, rows, details = {}) {
  return { name, version: officialVersion, enabled: false, installed: false, availability: 'installation', official: true,
    optional: true, rows, overrides: [], ...details };
}

function fixture(bundles, operation = null, exemptions = {}) {
  const calls = [];
  let reads = 0;
  const manager = {
    async listBundles() { ++reads; return structuredClone(bundles); },
    listVersionExemptions: () => ({ exemptions, warnings: [] }),
    async setBundleEnabled(name, enabled) {
      calls.push([name, enabled]);
      const bundle = bundles.find(row => row.name === name);
      if (operation) return operation(bundle, enabled);
      bundle.enabled = enabled;
      return { application: 'applied', changed: true };
    },
    installBundle() { assert.fail('Sync must never install bundles'); },
    removeBundle() { assert.fail('Sync must never remove bundles'); },
    setPluginEnabled() { assert.fail('Sync must never mutate individual plugin rows'); },
    setVersionExemption() { assert.fail('Sync must never grant exemptions'); },
  };
  return { manager, calls, get reads() { return reads; } };
}

const proposal = (name, enabled = true, observedVersion = version) => ({ name, version: observedVersion, enabled });

test('projects only locally authorized registry and reviewed shipped selections', async () => {
  const { manager } = fixture([
    registry('dsh-appearance', { enabled: true, source: 'dsh-appearance@1.2.3', config: { key: 'sensitive' } }),
    registry('dsh-office', { source: 'dsh-office@^1.2.3' }),
    shipped(badge, [{ rowId: 'skill-badge', moduleName: '@deepseek-ai/dsh-skill-badge' }]),
    shipped('@deepseek-ai/dsh-cua-bundle', [{ rowId: 'cua', moduleName: '@deepseek-ai/dsh-cua-macos' }]),
    registry('not-enrolled'),
  ]);
  const selection = await collectPluginSelection(manager, ['dsh-office', badge, 'dsh-appearance', '@deepseek-ai/dsh-cua-bundle']);
  assert.deepEqual(selection, [proposal(badge, false, officialVersion), proposal('dsh-appearance'), proposal('dsh-office', false)]);
  assert.doesNotMatch(JSON.stringify(selection), /sensitive|source|config/);
});

test('applies selected exact versions only, and repeats as a no-op', async () => {
  const { manager, calls } = fixture([
    registry('dsh-office'), registry('missing-allowlist', { enabled: true }), registry('excluded-by-absence', { enabled: true }),
    shipped(badge, [{ rowId: 'skill-badge', moduleName: '@deepseek-ai/dsh-skill-badge' }], { enabled: true }),
  ]);
  const list = [proposal('dsh-office'), proposal(badge, false, officialVersion), proposal('missing-allowlist', false)];
  const allow = new Set(['dsh-office', badge, 'excluded-by-absence']);
  const applied = await applyPluginSelection(manager, allow, list);
  assert.equal(applied.status, 'changed');
  assert.equal(applied.changed, 2);
  assert.deepEqual(applied.results.map(x => x.reason), ['selection-applied', 'selection-applied', 'not-allowlisted']);
  assert.deepEqual(calls, [['dsh-office', true], [badge, false]]);
  assert.equal((await applyPluginSelection(manager, allow, list)).status, 'unchanged');
  assert.equal(calls.length, 2);
  assert.equal((await manager.listBundles()).find(x => x.name === 'excluded-by-absence').enabled, true);
});

test('rejects invalid entire payloads, even when the first selection would apply', async () => {
  const fixtureState = fixture([registry('dsh-office')]);
  for (const bad of [
    proposal('dsh-office', true, '^1.2.3'), proposal('dsh-office\n'), proposal('other@latest'), proposal('name', 'true'),
    proposal('name', true, '1.2.3-04'), proposal('../plugin'), { ...proposal('name'), source: 'file:/plugin' },
    { ...proposal('name'), token: 'opaque' }, JSON.parse('{"name":"name","version":"1.2.3","enabled":true,"__proto__":{}}'),
    proposal('dsh-office', false), null,
  ]) {
    const result = await applyPluginSelection(fixtureState.manager, ['dsh-office'], [proposal('dsh-office'), bad]);
    assert.equal(result.reason, 'invalid-selection');
  }
  const oversized = Array.from({ length: MAX_PLUGIN_SELECTION + 1 }, (_, index) => proposal(`pkg-${index}`));
  assert.equal((await applyPluginSelection(fixtureState.manager, ['dsh-office'], oversized)).reason, 'invalid-selection');
  assert.equal((await applyPluginSelection(fixtureState.manager, ['dsh-office', '../bad'], [proposal('dsh-office')])).reason, 'invalid-allowlist');
  assert.equal(fixtureState.reads, 0);
  assert.deepEqual(fixtureState.calls, []);
});

test('protects management, platform, source, version, and row boundaries', async () => {
  const { manager, calls } = fixture([
    registry('dsh-cross-sync'), registry('@local/dsh-cross-sync'), registry('@deepseek-ai/dsh-experimental-auto-review'),
    registry('local-link', { update: undefined, source: 'link:/different/device' }), registry('git-bundle', { update: 'git' }),
    registry('protected-manager', { readOnlyReason: 'management-required' }), registry('mac-only', { error: { code: 'unsupported-platform' } }),
    registry('broken-bundle', { error: { code: 'other', diagnostic: 'secret profile path' } }),
    registry('blocked-dsh-version', { error: { code: 'incompatible-version' } }), registry('with-exemption'),
    registry('newer', { version: '2.0.0' }), registry('optional-missing', { availability: 'missing' }),
    registry('override', { overrides: ['approval'] }), registry('foreign-row', { rows: [{ rowId: 'auth', moduleName: '@deepseek-ai/dsh-deepseek-auth' }] }),
    registry('bad-subpath', { rows: [{ rowId: 'subpath', moduleName: 'bad-subpath/../auth' }] }),
    registry('other-config', { enabled: true, overrides: ['colliding-row'] }),
    registry('row-collision', { rows: [{ rowId: 'colliding-row', moduleName: 'row-collision' }] }),
    registry('unlisted-collision', { rows: [{ rowId: 'unlisted', moduleName: 'unlisted-collision', entryId: 'include:unlisted' }] }),
    registry('ambiguous'), registry('ambiguous'),
  ], null, { 'with-exemption@1.2.3': [officialVersion] });
  const names = [
    'dsh-cross-sync', '@local/dsh-cross-sync', '@deepseek-ai/dsh-experimental-auto-review', 'local-link', 'git-bundle',
    'protected-manager', 'mac-only', 'broken-bundle', 'blocked-dsh-version', 'with-exemption', 'newer',
    'optional-missing', 'missing', 'override', 'foreign-row', 'bad-subpath', 'row-collision', 'unlisted-collision', 'ambiguous',
  ];
  const result = await applyPluginSelection(manager, names, names.map(name => proposal(name)));
  assert.equal(result.status, 'unchanged');
  assert.deepEqual(result.results.map(x => x.reason), [
    'protected-bundle', 'protected-bundle', 'protected-bundle', 'unsupported-source', 'unsupported-source',
    'management-required', 'unsupported-platform', 'bundle-error', 'incompatible-version', 'version-exemption', 'version-mismatch',
    'not-installed', 'not-installed', 'overlapping-patch', 'unsupported-rows', 'unsupported-rows', 'row-conflict', 'row-conflict', 'ambiguous-bundle',
  ]);
  assert.doesNotMatch(JSON.stringify(result), /secret profile path|different\/device/);
  assert.deepEqual(calls, []);
});

test('reports persisted but not yet live, failures, override and changed-underfoot separately', async () => {
  const names = ['restart', 'failed', 'overridden', 'false-success', 'changed-version', 'uncertain'];
  const { manager } = fixture(names.map(name => registry(name)), (local, enabled) => {
    switch (local.name) {
      case 'restart': local.enabled = enabled; return { application: 'restart-required', changed: true };
      case 'failed': local.enabled = enabled; return { application: 'failed', changed: true, error: { diagnostic: 'do not copy me' } };
      case 'overridden': return { application: 'overridden', changed: false };
      case 'false-success': return { application: 'applied', changed: true };
      case 'changed-version': local.version = '2.0.0'; return { application: 'applied', changed: true };
      default: throw new Error('private detail');
    }
  });
  const result = await applyPluginSelection(manager, names, names.map(name => proposal(name)));
  assert.equal(result.status, 'changed');
  assert.equal(result.changed, 2);
  assert.deepEqual(result.results.map(x => [x.status, x.reason]), [
    ['pending', 'restart-required'], ['failed', 'activation-failed'], ['blocked', 'overridden'],
    ['failed', 'selection-not-saved'], ['failed', 'bundle-changed-during-apply'], ['failed', 'outcome-unknown'],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /do not copy me|private detail/);
});

test('disables cleanly when manager is unavailable or inventory cannot be read', async () => {
  assert.deepEqual(await collectPluginSelection(undefined, ['dsh-office']), []);
  assert.equal((await applyPluginSelection(undefined, ['dsh-office'], [proposal('dsh-office')])).results[0].reason, 'manager-unavailable');
  const manager = { listBundles: () => { throw new Error('private'); }, setBundleEnabled: () => assert.fail('unexpected toggle') };
  assert.equal((await applyPluginSelection(manager, ['dsh-office'], [proposal('dsh-office')])).results[0].reason, 'inventory-unavailable');
});

const syncVersions = { syncVersions: true };
const nextVersion = '1.2.4';
const accepted = (name, version) => ({ status: 'accepted', kind: 'registry', bundle: true, name, version, registry: 'private-registry' });
const installed = (name, version, application = 'applied') => ({ bundle: name, version, changed: true, application });

function versionFixture(bundles, behavior = {}, exemptions = {}) {
  const calls = [];
  const { manager } = fixture(bundles, (bundle, enabled) => {
    calls.push(['select', bundle.name, enabled]);
    if (behavior.select) return behavior.select(bundle, enabled);
    bundle.enabled = enabled;
    if (!enabled) bundle.rows.forEach(row => { delete row.entryId; });
    return { application: 'applied', changed: true };
  }, exemptions);
  manager.inspect = (...args) => {
    calls.push(['inspect', ...args]);
    if (behavior.inspect) return behavior.inspect(...args);
    const separator = args[0].lastIndexOf('@');
    return accepted(args[0].slice(0, separator), args[0].slice(separator + 1));
  };
  manager.installBundle = (...args) => {
    calls.push(['install', ...args]);
    if (behavior.install) return behavior.install(...args);
    const { expected } = args[1];
    bundles.push(registry(expected.name, { version: expected.version, source: args[0] }));
    return installed(expected.name, expected.version);
  };
  manager.listVersions = (...args) => {
    calls.push(['listVersions', ...args]);
    if (behavior.listVersions) return behavior.listVersions(...args);
    return { status: 'listed', installed: bundles.find(row => row.name === args[0])?.version,
      versions: [{ version: nextVersion, bundle: true }], registry: 'private-registry', omitted: 0 };
  };
  manager.updateBundle = (...args) => {
    calls.push(['update', ...args]);
    if (behavior.update) return behavior.update(...args);
    const [name, version] = args;
    const bundle = bundles.find(row => row.name === name);
    assert.equal(bundle.enabled, false, 'native update must not preserve a live selection');
    const from = bundle.version;
    bundle.version = version;
    bundle.source = `${name}@${version}`;
    return { from, to: version, step: 'install', result: installed(name, version) };
  };
  return { manager, calls };
}

test('version reconciliation is opt-in; installs an exact local name disabled before enabling its safe rows', async () => {
  const name = '@author/dsh-office';
  const { manager, calls } = versionFixture([]);
  const payload = [proposal(name)];
  assert.equal((await applyPluginSelection(manager, [name], payload)).results[0].reason, 'not-installed');
  assert.deepEqual(calls, []);
  const result = await applyPluginSelection(manager, [name], payload, syncVersions);
  assert.deepEqual(result, {
    status: 'changed', changed: 1, results: [{ ...payload[0], status: 'applied', reason: 'selection-applied', versionAction: 'install' }],
  });
  assert.deepEqual(calls, [
    ['inspect', `${name}@${version}`],
    ['install', `${name}@${version}`, { expected: { name, version }, enabled: false, saveExact: true }],
    ['select', name, true],
  ]);
  assert.equal((await applyPluginSelection(manager, [name], payload, syncVersions)).status, 'unchanged');
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /private-registry/);
});

test('requires matching registry inspect identity, kind, version and declaration', async () => {
  const name = 'dsh-app';
  for (const found of [
    { ...accepted(name, version), name: 'dsh-other' },
    { ...accepted(name, version), version: nextVersion },
    { ...accepted(name, version), kind: 'git' },
    { ...accepted(name, version), bundle: false },
    { status: 'refused', problem: 'not-found', reason: 'credential-containing diagnostic' },
  ]) {
    const { manager, calls } = versionFixture([], { inspect: () => found });
    const result = await applyPluginSelection(manager, [name], [proposal(name)], syncVersions);
    assert.equal(result.results[0].reason, 'registry-inspection-refused');
    assert.deepEqual(calls, [['inspect', `${name}@${version}`]]);
    assert.doesNotMatch(JSON.stringify(result), /diagnostic|credential|private-registry/);
  }
});

test('version sync leaves local, official, aliased, Git, protected, conflicted and exempt packages alone', async () => {
  const { manager, calls } = versionFixture([
    registry('unscoped-official', { official: true, installed: false, availability: 'missing' }),
    registry('unscoped-core', { official: false, installed: false, availability: 'installation' }),
    registry('git', { update: 'git', source: 'git+https://remote.example/private#abc' }),
    registry('alias', { update: undefined, source: 'alias@npm:some-other-name@1.2.3' }),
    registry('local-file', { update: undefined, source: 'file:/private' }),
    registry('platform', { error: { code: 'unsupported-platform' } }),
    registry('override', { overrides: ['global-entry'] }),
    registry('excluded'),
    shipped(badge, [{ rowId: 'skill-badge', moduleName: '@deepseek-ai/dsh-skill-badge' }]),
  ], {}, { [`exempt@${nextVersion}`]: ['0.2.3-alpha.4'] });
  const names = [badge, '@deepseek-ai/new', 'dsh-cross-sync', '@local/foo', 'unscoped-official', 'unscoped-core',
    'git', 'alias', 'local-file', 'platform', 'override', 'exempt', 'excluded'];
  const result = await applyPluginSelection(manager, names.slice(0, -1), names.map(name => proposal(name, true, nextVersion)), syncVersions);
  assert.deepEqual(calls, []);
  assert.deepEqual(result.results.map(row => row.reason), [
    'version-mismatch', 'protected-bundle', 'protected-bundle', 'protected-bundle', 'not-installed', 'unsupported-source',
    'unsupported-source', 'unsupported-source', 'unsupported-source', 'unsupported-platform', 'overlapping-patch', 'version-exemption', 'not-allowlisted',
  ]);
});

test('stages an enabled upgrade after stopping the old version and uses only native name and version', async () => {
  const name = 'upgrade';
  const old = registry(name, { enabled: true });
  old.rows[0].entryId = 'include:upgrade';
  const { manager, calls } = versionFixture([old]);
  const result = await applyPluginSelection(manager, [name], [proposal(name, true, nextVersion)], syncVersions);
  assert.equal(result.changed, 1);
  assert.equal(result.results[0].versionAction, 'upgrade');
  assert.equal(result.results[0].status, 'applied');
  assert.deepEqual(calls, [['listVersions', name], ['select', name, false], ['update', name, nextVersion], ['select', name, true]]);
});

test('does not stop an enabled bundle unless the exact acceptable upgrade is independently listed', async () => {
  const name = 'preflight';
  const listed = versions => ({ status: 'listed', installed: version, versions });
  const target = { version: nextVersion, bundle: true };
  for (const [response, reason] of [
    [{ status: 'refused', problem: 'network', reason: 'private registry diagnostics' }, 'version-preflight-refused'],
    [listed([]), 'version-preflight-refused'],
    [listed([target, target]), 'version-preflight-refused'],
    [listed([{ ...target, bundle: false }]), 'version-preflight-refused'],
    [listed([{ ...target, incompatible: { requirements: {} } }]), 'incompatible-version'],
    [listed([{ ...target, deprecated: 'private deprecation message' }]), 'version-deprecated'],
    [{ ...listed([target]), installed: nextVersion }, 'version-preflight-refused'],
  ]) {
    const old = registry(name, { enabled: true });
    const { manager, calls } = versionFixture([old], { listVersions: () => response });
    const result = await applyPluginSelection(manager, [name], [proposal(name, true, nextVersion)], syncVersions);
    assert.equal(result.results[0].reason, reason);
    assert.deepEqual(calls, [['listVersions', name]]);
    assert.equal(old.enabled, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('rechecks local inventory after remote metadata and does not overwrite a concurrent change', async () => {
  const name = 'racy';
  const incoming = [proposal(name, true, nextVersion)];
  const missing = [];
  const install = versionFixture(missing, {
    inspect() { missing.push(registry(name)); return accepted(name, nextVersion); },
  });
  const result = await applyPluginSelection(install.manager, [name], incoming, syncVersions);
  assert.equal(result.changed, 0);
  assert.equal(result.results[0].reason, 'bundle-changed-during-version-sync');
  assert.deepEqual(install.calls, [['inspect', `${name}@${nextVersion}`]]);

  const old = registry(name, { enabled: true });
  const update = versionFixture([old], {
    listVersions() {
      old.source = `${name}@^${version}`;
      return { status: 'listed', installed: version, versions: [{ version: nextVersion, bundle: true }] };
    },
  });
  const upgraded = await applyPluginSelection(update.manager, [name], incoming, syncVersions);
  assert.equal(upgraded.changed, 0);
  assert.equal(upgraded.results[0].reason, 'bundle-changed-during-version-sync');
  assert.deepEqual(update.calls, [['listVersions', name]]);
});

test('uses SemVer precedence for upgrades and does not change enablement across a blocked version mismatch', async () => {
  for (const [from, to, upgrades] of [
    ['1.2.3-rc.9', '1.2.3-rc.10', true], ['1.2.3-rc.10', '1.2.3-rc.9', false],
    ['1.2.3-1', '1.2.3-alpha', true], ['1.2.3-alpha', '1.2.3', true],
    ['1.2.3', '1.2.3-rc', false], ['1.2.3+mine', '1.2.3+yours', false],
    ['2.0.0', '1.99.99', false], ['0.9.10', '0.10.0', true],
  ]) {
    const { manager, calls } = versionFixture([registry('semver', { version: from })]);
    const result = await applyPluginSelection(manager, ['semver'], [proposal('semver', true, to)], syncVersions);
    assert.equal(result.results[0].reason, upgrades ? 'selection-applied' : 'version-mismatch', `${from} → ${to}`);
    assert.deepEqual(calls, upgrades ? [['update', 'semver', to], ['select', 'semver', true]] : []);
  }
});

test('will not upgrade during pending or unconfirmed deselection', async () => {
  const name = 'still-live';
  for (const [application, reason] of [['applied', 'row-conflict'], ['restart-required', 'version-deselection-restart-required']]) {
    const { manager, calls } = versionFixture([registry(name, { enabled: true,
      rows: [{ rowId: name, moduleName: name, entryId: `include:${name}` }] })], {
      select(bundle, enabled) { bundle.enabled = enabled; return { application, changed: true }; },
    });
    const result = await applyPluginSelection(manager, [name], [proposal(name, true, nextVersion)], syncVersions);
    assert.equal(result.results[0].reason, reason);
    assert.deepEqual(calls, [['listVersions', name], ['select', name, false]]);
  }
});

test('new package must be read back exact, safely inactive, and ready before it can be selected', async () => {
  const name = 'readback';
  for (const [details, application, reason] of [
    [{ overrides: ['global'] }, 'applied', 'overlapping-patch'],
    [{ error: { code: 'unsupported-platform' } }, 'applied', 'unsupported-platform'],
    [{ rows: [{ rowId: 'foreign', moduleName: 'different-package' }] }, 'applied', 'unsupported-rows'],
    [{ rows: [{ rowId: name, moduleName: name, entryId: `include:${name}` }] }, 'applied', 'row-conflict'],
    [{ version: nextVersion }, 'applied', 'version-not-verified'],
    [{ source: 'readback@^1.2.3' }, 'applied', 'version-not-verified'],
    [{}, 'restart-required', 'version-restart-required'],
  ]) {
    const bundles = [];
    const { manager, calls } = versionFixture(bundles, {
      install(spec) { bundles.push(registry(name, { source: spec, ...details })); return installed(name, version, application); },
    });
    const result = await applyPluginSelection(manager, [name], [proposal(name)], syncVersions);
    assert.deepEqual(calls.map(call => call[0]), ['inspect', 'install']);
    assert.equal(result.results[0].reason, reason);
    assert.equal(bundles[0].enabled, false);
  }
});

test('native failures restore only a verified safe previous selection and never approve builds', async () => {
  const name = 'native-failure';
  for (const restoreApplication of ['applied', 'failed']) {
    const previous = registry(name, { enabled: true });
    const { manager, calls } = versionFixture([previous], {
      update() {
        return { from: version, to: nextVersion, step: 'install',
          result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'private' },
            packageResult: { kind: 'build-blocked', output: 'private' }, pendingBuilds: ['private'] },
          restore: installed(name, version, restoreApplication) };
      },
    });
    const result = await applyPluginSelection(manager, [name], [proposal(name, true, nextVersion)], syncVersions);
    assert.equal(result.results[0].reason, 'build-approval-required');
    assert.equal(result.results[0].versionRestore, restoreApplication === 'applied' ? 'restored' : 'not-restored');
    assert.deepEqual(calls, [['listVersions', name], ['select', name, false], ['update', name, nextVersion],
      ...(restoreApplication === 'applied' ? [['select', name, true]] : [])]);
    assert.equal(result.changed, restoreApplication === 'applied' ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('keeps a staged upgrade disabled when its new patch would override another bundle', async () => {
  const name = 'new-overrides';
  const bundle = registry(name, { enabled: true });
  const { manager, calls } = versionFixture([bundle], {
    update() {
      bundle.version = nextVersion;
      bundle.source = `${name}@${nextVersion}`;
      bundle.overrides = ['somebody-elses-rows'];
      return { from: version, to: nextVersion, step: 'install', result: installed(name, nextVersion) };
    },
  });
  const result = await applyPluginSelection(manager, [name], [proposal(name, true, nextVersion)], syncVersions);
  assert.equal(result.changed, 1);
  assert.equal(result.results[0].reason, 'overlapping-patch');
  assert.equal(bundle.enabled, false);
  assert.deepEqual(calls, [['listVersions', name], ['select', name, false], ['update', name, nextVersion]]);
});

test('limits version attempts per pass and defers backoff items without reporting an attempt', async () => {
  const items = ['backoff', 'first', 'later'].map(name => proposal(name, false));
  const { manager, calls } = versionFixture([]);
  const result = await applyPluginSelection(manager, items.map(x => x.name), items, {
    syncVersions: true, allowVersionAttempt: item => item.name !== 'backoff',
  });
  assert.deepEqual(result.results.map(x => [x.reason, x.versionAction]), [
    ['version-backoff', undefined], ['version-installed', 'install'], ['version-budget', undefined],
  ]);
  assert.deepEqual(calls.map(call => call[0]), ['inspect', 'install']);
});

test('rechecks authorization after inspect and before activating a staged package', async () => {
  const name = 'revocation';
  for (const revokeAt of ['inspect', 'install']) {
    let authorized = true;
    const bundles = [];
    const { manager, calls } = versionFixture(bundles, {
      inspect() { if (revokeAt === 'inspect') authorized = false; return accepted(name, version); },
      install(spec) { authorized = false; bundles.push(registry(name, { source: spec })); return installed(name, version); },
    });
    const result = await applyPluginSelection(manager, [name], [proposal(name)], {
      syncVersions: true, isStillAllowed: (_item, action) => action !== 'install' || authorized,
    });
    assert.equal(result.results[0].reason, 'authorization-changed');
    assert.deepEqual(calls.map(call => call[0]), revokeAt === 'inspect' ? ['inspect'] : ['inspect', 'install']);
    assert.equal(result.changed, revokeAt === 'inspect' ? 0 : 1);
  }
});
