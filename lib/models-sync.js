import { createHash } from 'node:crypto';

export const DEFAULT_LOCAL_PATTERNS = ['ollama', 'lmstudio', 'lm-studio', 'llamacpp', 'llama-cpp', 'vllm', 'localai', 'mlx', 'xinference', 'jan', 'gpt4all'];
const LLM = 'llm-pi-ai', DEFAULT = 'agent-default-model', SUB = 'subagent-model-selection-settings', CODEX = 'codex-subscription';
const codexKeys = ['disabledModels', 'outputVerbosity', 'reasoningSummary', 'imageModel', 'imageQuality', 'quickQuotaMode', 'composerPredictions'];
const record = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v) => typeof v === 'string' && v.trim().length > 0;
const canonical = (v) => Array.isArray(v) ? v.map(canonical)
  : record(v) ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, canonical(v[key])])) : v;
const json = (v) => JSON.stringify(canonical(v));
const own = (o, k) => Object.hasOwn(o ?? {}, k) ? o[k] : undefined;
const URL_FIELDS = new Set(['url', 'baseurl', 'endpoint', 'endpointurl', 'proxyurl', 'issuerurl', 'jwksurl']);

function isSecretKey(key) {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (['apikeyenv', 'defaultmaxtokens', 'maxtokens', 'contextwindow'].includes(k)) return false;
  return ['__proto__', 'prototype', 'constructor'].includes(key)
    || /apikey|secret|password|passwd|authorization|cookie|credential|privatekey|accesstoken|refreshtoken|bearertoken|authtoken|sessiontoken|clientkey|signature|authentication|authheader/.test(k)
    || /token$|^(auth|key|bearer|headers?|sessionid|accesskey|accesskeyid|username|proxyauthenticate|oauth|oauth2)$/.test(k);
}

export function sanitizeSecretsDeep(value) {
  if (Array.isArray(value)) return value.map(sanitizeSecretsDeep).filter((v) => v !== undefined);
  if (!record(value)) return (value === null || ['string', 'boolean', 'number'].includes(typeof value)) ? value : undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
    if (isSecretKey(key)) return [];
    if (URL_FIELDS.has(key.toLowerCase().replace(/[^a-z0-9]/g, '')) && typeof entry === 'string') {
      // Do not expose credentials in URL userinfo, query or fragment.
      try {
        const url = new URL(entry);
        if (url.username || url.password || url.search || url.hash) {
          url.username = ''; url.password = ''; url.search = ''; url.hash = '';
          return [[key, url.href]];
        }
      } catch { return []; }
    }
    const clean = sanitizeSecretsDeep(entry);
    return clean === undefined ? [] : [[key, clean]];
  }));
}

const filterOptions = (filter) => ({ excludeLocalModels: true, ...filter });
function hasLocalName(values, filterConfig) {
  const patterns = Array.isArray(filterConfig?.excludePatterns) ? filterConfig.excludePatterns : DEFAULT_LOCAL_PATTERNS;
  return values.some((v) => typeof v === 'string' && patterns.some((p) => nonempty(p) && v.toLowerCase().includes(p.toLowerCase())));
}

export function isLocalProvider(providerId, providerCfg, filterConfig) {
  if (!filterConfig?.excludeLocalModels) return false;
  if (hasLocalName([providerId, providerCfg?.displayName], filterConfig)) return true;
  if (typeof providerCfg?.baseURL === 'string') {
    try {
      const url = new URL(providerCfg.baseURL);
      if (['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(url.hostname)) {
        return !(filterConfig.includeMagpieGateway !== false && (String(providerId).toLowerCase().startsWith('magpie') || url.port === '3425'));
      }
    } catch { /* Invalid URL is not evidence of local inference. */ }
  }
  return false;
}

export function isLocalModel(_providerId, model, filterConfig) {
  return !!filterConfig?.excludeLocalModels && hasLocalName([model?.id, model?.name], filterConfig);
}

async function descriptors(settings, warnings) {
  try {
    const list = await settings?.describe?.({ redactSecrets: true });
    return Object.fromEntries((Array.isArray(list) ? list : []).filter((d) => nonempty(d?.ns ?? d?.namespace)).map((d) => [d.ns ?? d.namespace, d.value]));
  } catch { warnings?.push('Could not read settings descriptors'); return {}; }
}

const validSelection = (route) => record(route) && nonempty(route.provider) && nonempty(route.model);
const routeKey = (provider, model) => JSON.stringify([provider, model]);
const pickCodex = (v) => Object.fromEntries(codexKeys.filter((key) => own(v, key) !== undefined).map((key) => [key, v[key]]));

function filteredPayload(source, filter, knownProviders = {}) {
  const clean = sanitizeSecretsDeep(source) ?? {};
  const payload = {}, syncedProviders = [], skippedLocalProviders = [];
  let syncedModelsCount = 0, skippedLocalModelsCount = 0;
  const providers = clean[LLM]?.providers;
  if (record(providers)) {
    const synced = [];
    for (const [id, cfg] of Object.entries(providers).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      if (!record(cfg)) continue;
      const { displayName, baseURL } = cfg;
      const models = Array.isArray(cfg.models) ? cfg.models.filter((m) => record(m) && nonempty(m.id)) : [];
      if (isLocalProvider(id, cfg, filter) || isLocalProvider(id, own(knownProviders, id), filter)) {
        skippedLocalProviders.push({ id, displayName, baseURL, reason: 'local-provider' });
        skippedLocalModelsCount += models.length;
        continue;
      }
      const kept = models.filter((m) => !isLocalModel(id, m, filter));
      syncedModelsCount += kept.length;
      skippedLocalModelsCount += models.length - kept.length;
      synced.push([id, { ...cfg, ...(Array.isArray(cfg.models) ? { models: kept } : {}) }]);
      syncedProviders.push({ id, displayName, baseURL, modelCount: kept.length, models: kept.map((m) => m.id) });
    }
    payload[LLM] = { providers: Object.fromEntries(synced) };
  }

  const excluded = (route) => !validSelection(route) || [providers, knownProviders].some((map) => {
    const provider = own(map, route.provider);
    const model = Array.isArray(provider?.models) ? provider.models.find((m) => m?.id === route.model) : undefined;
    return isLocalProvider(route.provider, provider, filter) || isLocalModel(route.provider, model ?? { id: route.model }, filter);
  });
  if (!excluded(clean[DEFAULT])) payload[DEFAULT] = clean[DEFAULT];
  if (record(clean[SUB])) {
    const { allowedModels, ...rest } = clean[SUB];
    payload[SUB] = { ...rest, ...(Array.isArray(allowedModels) ? { allowedModels: allowedModels.filter((m) => !excluded(m)) } : {}) };
  }
  const codex = pickCodex(clean[CODEX]);
  if (Object.keys(codex).length) payload[CODEX] = codex;
  return { payload, preview: { syncedProviders, skippedLocalProviders, syncedModelsCount, skippedLocalModelsCount,
    defaultModel: payload[DEFAULT] ?? null, subagentAllowedCount: payload[SUB]?.allowedModels?.length ?? 0,
    codexPrefsIncluded: !!payload[CODEX] } };
}

export async function collectLocalModelConfig({ settings, agentDefaultModel, filterConfig } = {}) {
  const source = await descriptors(settings);
  if (!validSelection(source[DEFAULT])) {
    try { source[DEFAULT] = await agentDefaultModel?.currentSelection?.(); } catch { /* Optional service. */ }
  }
  const result = filteredPayload(source, filterOptions(filterConfig));
  return { hash: createHash('sha256').update(json(result.payload)).digest('hex'), ...result };
}

export async function applyRemoteModelConfig(remoteBundle, { settings, agentDefaultModel, filterConfig } = {}) {
  const warnings = [], updatedSections = [];
  if (!record(remoteBundle?.payload)) return { status: 'skipped', updatedSections, warnings: ['Invalid model payload'] };
  const current = sanitizeSecretsDeep(await descriptors(settings, warnings));
  const localProviders = current[LLM]?.providers ?? {};
  const filter = filterOptions(filterConfig);
  const { payload } = filteredPayload(remoteBundle.payload, filter, localProviders);
  let attempted = false;
  async function apply(ns, patch, before, commit) {
    if (!Object.keys(patch).length || Object.keys(patch).every((key) => json(patch[key]) === json(own(before, key)))) return;
    attempted = true;
    if (!commit && typeof settings?.update !== 'function') { warnings.push(`Settings writer unavailable for ${ns}`); return; }
    try {
      if (commit) await commit(); else await settings.update(ns, patch);
      updatedSections.push(ns);
    } catch { warnings.push(`Could not update ${ns}`); }
  }

  if (payload[LLM] && Object.keys(payload[LLM].providers).length) {
    const providers = { ...localProviders };
    for (const [id, incoming] of Object.entries(payload[LLM].providers)) {
      const local = own(localProviders, id);
      const merged = { ...local, ...incoming };
      if (Array.isArray(incoming.models)) {
        const models = new Map((Array.isArray(local?.models) ? local.models : []).filter((m) => nonempty(m?.id)).map((m) => [m.id, m]));
        for (const model of incoming.models) {
          const existing = models.get(model.id);
          if (!isLocalModel(id, existing, filter)) models.set(model.id, { ...existing, ...model });
        }
        merged.models = [...models.values()];
      }
      providers[id] = merged;
    }
    await apply(LLM, { providers }, current[LLM]);
  }
  if (payload[DEFAULT]) {
    let before = current[DEFAULT];
    if (!validSelection(before)) {
      try { before = sanitizeSecretsDeep(await agentDefaultModel?.currentSelection?.()); } catch { /* Compare against descriptor. */ }
    }
    await apply(DEFAULT, payload[DEFAULT], before, typeof agentDefaultModel?.saveSelection === 'function'
      ? () => agentDefaultModel.saveSelection(payload[DEFAULT]) : undefined);
  }
  if (payload[SUB]) {
    const patch = { ...payload[SUB] };
    if (Array.isArray(patch.allowedModels)) {
      const routes = new Map(patch.allowedModels.map((m) => [routeKey(m.provider, m.model), m]));
      const localRoutes = current[SUB]?.allowedModels;
      for (const route of Array.isArray(localRoutes) ? localRoutes : []) {
        if (!validSelection(route)) continue;
        const cfg = own(localProviders, route.provider);
        const model = (Array.isArray(cfg?.models) ? cfg.models.find((m) => m?.id === route.model) : undefined) ?? { id: route.model };
        if (isLocalProvider(route.provider, cfg, filter) || isLocalModel(route.provider, model, filter)) routes.set(routeKey(route.provider, route.model), route);
      }
      patch.allowedModels = [...routes.values()];
    }
    await apply(SUB, patch, current[SUB]);
  }
  if (payload[CODEX] && Object.hasOwn(current, CODEX)) await apply(CODEX, payload[CODEX], current[CODEX]);
  return { status: updatedSections.length ? 'applied' : attempted || !Object.keys(payload).length ? 'skipped' : 'unchanged', updatedSections, warnings };
}
