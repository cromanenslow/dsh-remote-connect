// Only saved bundle selection and exact version are shared. Source specs,
// row settings, build approvals and credentials never leave this Host.
import { compareVersions } from './update-release.js';

export const MAX_PLUGIN_SELECTION = 64;
const MAX_VERSION_ATTEMPTS = 1;

const SHIPPED = new Map([
  ['@deepseek-ai/dsh-experimental-badge-skill-bundle', ['skill-badge', '@deepseek-ai/dsh-skill-badge']],
  ['@deepseek-ai/dsh-timeline', ['timeline-experimental', '@deepseek-ai/dsh-timeline']],
]);
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MODULE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const MANAGER_REASONS = new Set([
  'management-required', 'unaddressable', 'unsupported-platform', 'incompatible-version',
  'not-bundle', 'bundle-in-use', 'operation-error',
]);

export function isValidPluginBundleName(value) {
  return typeof value === 'string' && value.length <= 214 && value === value.trim() && NAME.test(value);
}

function exactVersion(value) {
  if (typeof value !== 'string' || value.length > 128 || value !== value.trim()) return false;
  const match = VERSION.exec(value);
  return Boolean(match && !match[1]?.split('.').some(part => /^0\d+$/.test(part)));
}

function protectedName(name) {
  return SHIPPED.has(name) || name.startsWith('@deepseek-ai/') || name.startsWith('@local/') || name === 'dsh-cross-sync';
}

function localAllowlist(value) {
  if (value === undefined) return new Set();
  const array = Array.isArray(value);
  if (!array && !(value instanceof Set)) return null;
  if ((array ? value.length : value.size) > MAX_PLUGIN_SELECTION) return null;
  const names = new Set();
  for (const name of value) {
    if (!isValidPluginBundleName(name)) return null;
    names.add(name);
  }
  return names;
}

function remoteEntries(value) {
  if (!Array.isArray(value) || value.length > MAX_PLUGIN_SELECTION) return null;
  const seen = new Set();
  const entries = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).length !== 3 || !Object.hasOwn(item, 'name')
        || !Object.hasOwn(item, 'version') || !Object.hasOwn(item, 'enabled')) return null;
    const { name, version, enabled } = item;
    if (!isValidPluginBundleName(name) || !exactVersion(version) || typeof enabled !== 'boolean' || seen.has(name)) return null;
    seen.add(name);
    entries.push({ name, version, enabled });
  }
  return entries;
}

async function inventory(manager) {
  const bundles = await manager.listBundles();
  if (!Array.isArray(bundles)) throw new Error('Invalid Plugin Manager inventory');
  const names = new Map();
  for (const bundle of bundles) {
    if (!isValidPluginBundleName(bundle?.name)) continue;
    names.set(bundle.name, names.has(bundle.name) ? null : bundle);
  }
  const exemptions = typeof manager.listVersionExemptions === 'function' ? await manager.listVersionExemptions() : null;
  return {
    names, bundles, exemptions: exemptions?.exemptions,
    exemptionCheckComplete: !!exemptions?.exemptions && typeof exemptions.exemptions === 'object'
      && !Array.isArray(exemptions.exemptions) && Array.isArray(exemptions.warnings) && !exemptions.warnings.length,
  };
}

function managerReason(value, fallback) {
  return MANAGER_REASONS.has(value) ? value : fallback;
}

function ownModule(name, module) {
  if (module === name) return true;
  return module.startsWith(`${name}/`)
    && module.slice(name.length + 1).split('/').every(part => part === part.trim() && MODULE_SEGMENT.test(part));
}

function refusal(state, name) {
  const shipped = SHIPPED.get(name);
  if (!shipped && protectedName(name)) return 'protected-bundle';
  const bundle = state.names.get(name);
  if (bundle === null) return 'ambiguous-bundle';
  if (!bundle) return 'not-installed';
  if (bundle.readOnlyReason !== undefined) return managerReason(bundle.readOnlyReason, 'read-only');
  if (bundle.error !== undefined) return managerReason(bundle.error?.code, 'bundle-error');
  if (bundle.availability === 'missing') return 'not-installed';
  if (!exactVersion(bundle.version) || typeof bundle.enabled !== 'boolean') return 'invalid-local-inventory';
  // `installed` means a profile dependency, so installation-owned bundles
  // are present even when Plugin Manager reports installed:false.
  if (shipped) {
    if (bundle.official !== true || bundle.optional !== true || bundle.availability !== 'installation') return 'unsupported-source';
  } else if (bundle.official !== false || bundle.installed !== true || bundle.availability !== 'profile' || bundle.update !== 'registry') {
    // In-process listBundles classifies own-name registry dependencies as
    // 'registry'; Git, aliases, and filesystem specs do not qualify.
    return 'unsupported-source';
  }
  if (state.exemptions && Object.hasOwn(state.exemptions, `${name}@${bundle.version}`)) return 'version-exemption';
  if (!Array.isArray(bundle.overrides) || bundle.overrides.length !== 0) return 'overlapping-patch';
  const rows = bundle.rows;
  if (!Array.isArray(rows) || rows.length === 0) return 'unsupported-rows';
  if (shipped && (rows.length !== 1 || rows[0]?.rowId !== shipped[0] || rows[0]?.moduleName !== shipped[1])) return 'unsupported-rows';
  const rowIds = new Set();
  for (const row of rows) {
    if (typeof row?.rowId !== 'string' || !row.rowId || typeof row.moduleName !== 'string'
        || (!shipped && !ownModule(name, row.moduleName))) return 'unsupported-rows';
    if (rowIds.has(row.rowId)) return 'row-conflict';
    rowIds.add(row.rowId);
  }
  if (state.bundles.some(other => other?.name !== name && other?.enabled === true
      && (other.rows?.some?.(row => rowIds.has(row?.rowId)) || other.overrides?.some?.(id => rowIds.has(id))))) return 'row-conflict';
  return null;
}

export async function collectPluginSelection(pluginManager, allowedBundles) {
  const allowed = localAllowlist(allowedBundles);
  if (!allowed?.size || typeof pluginManager?.listBundles !== 'function') return [];
  const state = await inventory(pluginManager);
  return [...allowed].sort().flatMap(name => {
    if (refusal(state, name)) return [];
    const { version, enabled } = state.names.get(name);
    return [{ name, version, enabled }];
  });
}

export async function availablePluginSelections(pluginManager) {
  if (typeof pluginManager?.listBundles !== 'function') return [];
  const state = await inventory(pluginManager);
  return [...state.names.keys()].filter(name => !refusal(state, name)).sort().slice(0, MAX_PLUGIN_SELECTION);
}

function allow(check, item, versionAction) {
  if (check === undefined) return true;
  try { return check({ ...item }, versionAction) === true; }
  catch { return false; }
}

function exemptionRefusal(state, name, version) {
  if (!state.exemptionCheckComplete) return 'exemptions-unavailable';
  if (Object.hasOwn(state.exemptions, `${name}@${version}`)) return 'version-exemption';
  return null;
}

function inactiveRefusal(state, name, version) {
  const reason = exemptionRefusal(state, name, version) ?? refusal(state, name);
  if (reason) return reason;
  const bundle = state.names.get(name);
  if (bundle.version !== version || bundle.enabled !== false) return 'bundle-changed-during-version-sync';
  if (bundle.rows.some(row => row.entryId !== undefined)) return 'row-conflict';
  return null;
}

function packageFailure(decision) {
  if (decision?.application === 'cancelled' || decision?.application === 'overridden') {
    return ['blocked', decision.application];
  }
  if (decision?.application !== 'failed') return ['failed', 'version-outcome-unknown'];
  if (decision.packageResult?.kind === 'build-blocked') {
    return ['blocked', 'build-approval-required'];
  }
  return ['failed', managerReason(decision.error?.code, 'version-operation-failed')];
}

// Only the native Plugin Manager touches dependencies. Its inspect() refuses
// installed names; updateBundle() performs its own exact registry preflight.
// Its update preserves the current selection, so stop an enabled bundle first
// and verify it is inactive before the new package can be staged.
async function reconcileVersion(manager, state, item, action, isStillAllowed) {
  const { name, version } = item;
  const initial = state.names.get(name);
  const spec = `${name}@${version}`;
  const permitted = () => allow(isStillAllowed, item, action);
  let observed = state;
  let mutationStarted = false;
  let versionRestore;
  const readback = async () => {
    try { return (observed = await inventory(manager)); }
    catch { return null; }
  };
  const finish = (status, reason) => {
    const current = observed.names.get(name);
    const changed = mutationStarted && current !== null
      && (current?.version !== initial?.version || current?.enabled !== initial?.enabled);
    return { status, reason, state: observed, changed, versionRestore };
  };

  if (action === 'install') {
    let inspection;
    try { inspection = await manager.inspect(spec); }
    catch { return finish('failed', 'registry-inspection-unavailable'); }
    if (inspection?.status !== 'accepted' || inspection.kind !== 'registry' || inspection.bundle !== true
        || inspection.name !== name || inspection.version !== version) {
      return finish('blocked', 'registry-inspection-refused');
    }
    if (!await readback()) return finish('failed', 'readback-unavailable');
    if (observed.names.has(name)) return finish('blocked', 'bundle-changed-during-version-sync');
  } else if (initial.enabled) {
    // updateBundle performs its authoritative check after we stop the old
    // bundle. First confirm the exact newer version is listed and compatible,
    // so a stale mirror, omitted target or query failure does not disturb it.
    let listed;
    try { listed = await manager.listVersions(name); }
    catch { return finish('failed', 'version-preflight-unavailable'); }
    if (listed?.status !== 'listed' || listed.installed !== initial.version || !Array.isArray(listed.versions)) {
      return finish('blocked', 'version-preflight-refused');
    }
    const matches = listed.versions.filter(row => row?.version === version);
    if (matches.length !== 1 || matches[0].bundle !== true) return finish('blocked', 'version-preflight-refused');
    if (matches[0].incompatible !== undefined) return finish('blocked', 'incompatible-version');
    if (matches[0].deprecated !== undefined) return finish('blocked', 'version-deprecated');
    if (!await readback()) return finish('failed', 'readback-unavailable');
    const beforeStop = observed.names.get(name);
    const unsafe = exemptionRefusal(observed, name, version) ?? refusal(observed, name);
    if (unsafe) return finish('blocked', unsafe);
    if (beforeStop.version !== initial.version || beforeStop.source !== initial.source || beforeStop.enabled !== true) {
      return finish('blocked', 'bundle-changed-during-version-sync');
    }
    if (!permitted()) return finish('blocked', 'authorization-changed');
    let stop;
    mutationStarted = true;
    try { stop = await manager.setBundleEnabled(name, false); }
    catch { await readback(); return finish('failed', 'version-deselection-unknown'); }
    if (!await readback()) return finish('failed', 'readback-unavailable');
    if (stop?.application === 'restart-required' && observed.names.get(name)?.version === initial.version
        && observed.names.get(name)?.enabled === false) return finish('pending', 'version-deselection-restart-required');
    if (stop?.application !== 'applied' || stop.changed !== true) {
      return finish('blocked', 'version-deselection-not-confirmed');
    }
  }

  const problem = exemptionRefusal(observed, name, version)
    ?? (initial ? inactiveRefusal(observed, name, initial.version) : null);
  if (problem) return finish('blocked', problem);
  if (!permitted()) return finish('blocked', 'authorization-changed');
  let update;
  let decision;
  mutationStarted = true;
  try {
    // Do not forward a spec, registry or build approvals from either peer.
    // Native pnpm still respects build permissions already granted locally.
    if (action === 'install') decision = await manager.installBundle(spec, { expected: { name, version }, enabled: false, saveExact: true });
    else {
      update = await manager.updateBundle(name, version);
      decision = update?.result;
    }
  } catch { await readback(); return finish('failed', 'version-outcome-unknown'); }
  if (!await readback()) return finish('failed', 'readback-unavailable');

  if (action === 'upgrade' && (update?.from !== initial.version || update.to !== version)) {
    return finish('failed', 'version-outcome-unknown');
  }
  if (decision?.application !== 'applied' && decision?.application !== 'restart-required') {
    // A confirmed failure may leave the original dependency intact, or the
    // manager may have reinstalled it. Only restore a proven safe, stopped
    // original version, never the proposed version or an uncertain rollback.
    if (initial?.enabled && ['failed', 'cancelled'].includes(decision?.application)) {
      versionRestore = 'not-restored';
      if (['check', 'remove', 'install'].includes(update.step)
          && (!update.restore || (update.restore.application === 'applied'
            && update.restore.bundle === name && update.restore.version === initial.version))
          && !inactiveRefusal(observed, name, initial.version) && permitted()) {
        try {
          const restored = await manager.setBundleEnabled(name, true);
          const saved = await readback();
          const current = saved?.names.get(name);
          if (restored?.application === 'applied' && current?.version === initial.version
              && current.enabled === true && !refusal(saved, name)) versionRestore = 'restored';
          else if (restored?.application === 'restart-required' && current?.version === initial.version
              && current.enabled === true) versionRestore = 'restart-required';
        } catch { await readback(); }
      }
    }
    return finish(...packageFailure(decision));
  }

  const current = observed.names.get(name);
  if ((update && (update.step !== 'install' || update.restore !== undefined))
      || decision.changed !== true || decision.bundle !== name || decision.version !== version
      || current?.version !== version || current.source !== spec) return finish('failed', 'version-not-verified');
  const unsafe = inactiveRefusal(observed, name, version);
  if (unsafe) return finish('blocked', unsafe);
  if (decision.application === 'restart-required') return finish('pending', 'version-restart-required');
  return finish('ready');
}

// The caller must separately authorize the source device and serialize local
// reconciliation. DSH exposes no atomic expected-current-state condition for
// either setBundleEnabled or updateBundle; independent manager writes can race.
export async function applyPluginSelection(pluginManager, allowedBundles, remoteSelection, options) {
  const allowed = localAllowlist(allowedBundles);
  const proposed = remoteEntries(remoteSelection);
  const aggregate = { status: 'unchanged', changed: 0, results: [] };
  if (!proposed) return { ...aggregate, reason: 'invalid-selection' };
  if (!allowed) return { ...aggregate, reason: 'invalid-allowlist' };
  if (!proposed.length) return aggregate;
  let versionAttempts = 0;
  for (const item of proposed) {
    const { name, version, enabled } = item;
    let versionAction;
    let versionRestore;
    let changed = false;
    const report = (status, reason) => {
      if (changed) ++aggregate.changed;
      aggregate.results.push({ ...item, status, reason, ...(versionAction ? { versionAction } : {}), ...(versionRestore ? { versionRestore } : {}) });
    };
    if (!allowed.has(name)) { report('skipped', 'not-allowlisted'); continue; }
    if (typeof pluginManager?.listBundles !== 'function' || typeof pluginManager?.setBundleEnabled !== 'function') {
      report('blocked', 'manager-unavailable'); continue;
    }
    let state;
    try { state = await inventory(pluginManager); }
    catch { report('blocked', 'inventory-unavailable'); continue; }
    const reason = refusal(state, name);
    let local = state.names.get(name);
    if (options?.syncVersions === true && (reason === 'not-installed' || (!reason && local.version !== version))) {
      // An absent name can be inspected, but an inventory row (even one marked
      // missing) may reserve the name for an official or existing local source.
      const action = reason ? 'install' : 'upgrade';
      if (protectedName(name) || (action === 'install' && state.names.has(name))) {
        report('blocked', reason ?? 'version-mismatch'); continue;
      }
      if (action === 'upgrade' && compareVersions(version, local.version) <= 0) {
        report('blocked', 'version-mismatch'); continue;
      }
      const exemption = exemptionRefusal(state, name, version);
      if (exemption) { report('blocked', exemption); continue; }
      if ((action === 'install' && (typeof pluginManager.inspect !== 'function' || typeof pluginManager.installBundle !== 'function'))
          || (action === 'upgrade' && (typeof pluginManager.updateBundle !== 'function'
            || (local.enabled && typeof pluginManager.listVersions !== 'function')))) {
        report('blocked', 'version-manager-unavailable'); continue;
      }
      if (!allow(options.isStillAllowed, item, action)) { report('blocked', 'authorization-changed'); continue; }
      if (versionAttempts >= MAX_VERSION_ATTEMPTS) { report('skipped', 'version-budget'); continue; }
      if (!allow(options.allowVersionAttempt, item, action)) { report('skipped', 'version-backoff'); continue; }
      ++versionAttempts;
      versionAction = action;
      const reconciled = await reconcileVersion(pluginManager, state, item, action, options.isStillAllowed);
      changed = reconciled.changed;
      versionRestore = reconciled.versionRestore;
      if (reconciled.status !== 'ready') { report(reconciled.status, reconciled.reason); continue; }
      local = reconciled.state.names.get(name);
    } else if (reason || local.version !== version) {
      report('blocked', reason ?? 'version-mismatch'); continue;
    }
    if (local.enabled === enabled) {
      if (versionAction) report('applied', versionAction === 'install' ? 'version-installed' : 'version-upgraded');
      else report('unchanged', 'already-selected');
      continue;
    }
    // For a deselected layer any entryId indicates a collision or a still
    // loaded row awaiting restart, not a fresh layer that may be activated.
    if (enabled && local.rows.some(row => row.entryId !== undefined)) { report('blocked', 'row-conflict'); continue; }
    if (!allow(options?.isStillAllowed, item, versionAction)) { report('blocked', 'authorization-changed'); continue; }

    let decision;
    try { decision = await pluginManager.setBundleEnabled(name, enabled); }
    catch { report('failed', 'outcome-unknown'); continue; }
    let observed;
    try { observed = await inventory(pluginManager); }
    catch { report('failed', 'readback-unavailable'); continue; }
    const current = observed.names.get(name);
    if (!current || current.version !== version) { report('failed', 'bundle-changed-during-apply'); continue; }
    const saved = current.enabled === enabled;
    if (saved && decision?.changed === true) changed = true;
    switch (decision?.application) {
      case 'applied': {
        const localProblem = refusal(observed, name);
        if (localProblem) report('failed', localProblem);
        else report(saved ? 'applied' : 'failed', saved ? 'selection-applied' : 'selection-not-saved');
        break;
      }
      case 'restart-required': report(saved ? 'pending' : 'failed', saved ? 'restart-required' : 'selection-not-saved'); break;
      case 'overridden': report('blocked', 'overridden'); break;
      case 'cancelled': report('blocked', 'cancelled'); break;
      case 'failed': report('failed', managerReason(decision.error?.code, 'activation-failed')); break;
      default: report('failed', 'outcome-unknown');
    }
  }
  if (aggregate.changed > 0) aggregate.status = 'changed';
  return aggregate;
}
