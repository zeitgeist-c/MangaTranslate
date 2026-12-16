'use strict';
/* T() is provided by the importing service-worker scope (background.js); do not redeclare here. */
let mlOffscreenReady;
const mlCalls = new Map();
const mlLocalRequests = new Map();
const mlRouterQueue = new MLQueue(limit => chrome.storage?.local?.set({ mlParallelLimit: limit }).catch(() => {}));
let mlManualOwner = 0;
const mlCooldowns = new Map(); let mlCooldownWrites = Promise.resolve();
const mlRegionCalls = new Map(), mlCapabilityCalls = new Map(), mlCapabilityMemory = new Map();
let mlModelPrefsWrites = Promise.resolve();
const mlModelRefreshes = new Map();
// A timed-out model keeps smaller groups for a while; a finished group clears it.
const mlTimeoutShrink = new Map(), ML_TIMEOUT_SHRINK_MS = 30 * 60 * 1000, ML_TIMEOUT_SHRINK_MIN = 2;
function mlNoteTimeout(model, attempted) {
  const prev = mlTimeoutShrink.get(model), cap = Math.max(ML_TIMEOUT_SHRINK_MIN, Math.floor((attempted || 0) / 2));
  mlTimeoutShrink.set(model, { regions: Math.min(prev && prev.until > Date.now() ? prev.regions : Infinity, cap), until: Date.now() + ML_TIMEOUT_SHRINK_MS });
}
function mlApplyShrink(model, regions) {
  const shrink = mlTimeoutShrink.get(model);
  if (!shrink) return regions;
  if (shrink.until <= Date.now()) { mlTimeoutShrink.delete(model); return regions; }
  return Math.min(regions, shrink.regions);
}
// Translation sends share a durable rolling window across tabs, jobs and worker restarts.
const ML_KEY_RPM = 10, ML_KEY_WINDOW_MS = 60000, ML_RESERVATION_MARGIN_MS = 1000;
const mlDispatchLocks = new Map(), mlGeminiLastSend = new Map();
const mlGeminiResponses = new Map();
async function mlListProviderKeys(provider) {
  if (typeof MLKeys !== 'undefined' && typeof MLKeys.all === 'function') {
    const list = await MLKeys.all(provider);
    if (list.length) return list.map(entry => entry.key);
  }
  const single = await mlKey(provider);
  return single ? [single] : [];
}
async function mlKeyFingerprint(key) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
function mlDispatchTranslation(config, override, owner, send) {
  const { provider, model } = config, storageKey = 'mlTranslationBudget:' + provider;
  const next = (mlDispatchLocks.get(provider) || Promise.resolve()).then(async () => {
    await mlQueueReady;
    const keys = [...new Set(override ? [override] : await mlListProviderKeys(provider))];
    const providerName = provider === 'gemini' ? 'Gemini' : 'OpenRouter';
    if (!keys.length) throw new Error(T('pg_provider_key_missing', { provider: providerName }));
    if (provider === 'gemini' && !(globalThis.mlLaneCutUntil > Date.now())) globalThis.mlGeminiLanes = Math.min(4, keys.length);

    const ids = await Promise.all(keys.map(mlKeyFingerprint));
    const stored = (await chrome.storage.local.get(storageKey))[storageKey] || {};
    const last = ids.indexOf(stored.last);
    const active = last < 0 && keys.length > 1 && typeof MLKeys !== 'undefined' && typeof MLKeys.active === 'function'
      ? keys.indexOf(await MLKeys.active(provider)) : 0;
    const first = last < 0 ? Math.max(0, active) : (last + 1) % keys.length;
    const now = Date.now();
    const recent = Object.fromEntries(Object.entries(stored.recent || {})
      .filter(([id, times]) => /^[a-f0-9]{64}$/.test(id) && Array.isArray(times))
      .map(([id, times]) => [id, times.filter(time => Number.isFinite(time) && time > now - ML_KEY_WINDOW_MS)])
      .filter(([, times]) => times.length));
    const order = keys.map((_, step) => (first + step) % keys.length);
    const index = order.find(i => (recent[ids[i]]?.length || 0) < ML_KEY_RPM);
    if (index === undefined) {
      const retryAt = Math.min(...ids.map(id => recent[id][0] + ML_KEY_WINDOW_MS));
      throw Object.assign(new Error(T('pg_keys_cooldown', { provider: providerName })), {
        code: 'PROVIDER_COOLDOWN', retryAt, notSent: true, stopJob: true, cooldownScope: 'key'
      });
    }
    const id = ids[index], times = recent[id] || [];
    if (provider === 'gemini') {
      await mlGeminiResponses.get(id);
      if (times.length) {
        const gap = Number.isFinite(globalThis.mlGeminiGapMs) ? globalThis.mlGeminiGapMs : 2500;
        const wait = (mlGeminiLastSend.get(id) ?? times.at(-1)) + gap - Date.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      }
    }
    const checkDispatch = () => {
      const cooldown = mlCooldownError(model, provider);
      if (cooldown) throw cooldown;
      if (mlRouterQueue.paused.has(owner)) throw Object.assign(new Error(T('panel_paused_abort')), { notSent: true, code: 'JOB_PAUSED' });
      if (mlRouterQueue.isBlocked(owner)) throw Object.assign(new Error(T('panel_scan_stopped')), { notSent: true, stopJob: true, code: 'DISPATCH_STOPPED' });
    };
    checkDispatch();
    // Persist first. A reservation stays valid slightly longer than the actual send.
    const reservedUntil = Date.now() + ML_RESERVATION_MARGIN_MS;
    recent[id] = [...times, reservedUntil];
    try {
      await chrome.storage.local.set({ [storageKey]: { last: override ? stored.last || id : id, recent } });
    } catch {
      throw Object.assign(new Error(T('pg_storage_failed')), { notSent: true, stopJob: true, code: 'LOCAL_STORAGE_FAILED' });
    }
    checkDispatch();
    if (Date.now() > reservedUntil) throw Object.assign(new Error(T('pg_storage_failed')), { notSent: true, stopJob: true, code: 'LOCAL_STORAGE_FAILED' });
    // Only selection and reservation are serialized. Responses can finish in parallel.
    const response = send(keys[index]);
    if (provider === 'gemini') {
      mlGeminiLastSend.set(id, Date.now());
      const pending = Promise.resolve(response).catch(() => {});
      mlGeminiResponses.set(id, pending);
      pending.then(() => { if (mlGeminiResponses.get(id) === pending) mlGeminiResponses.delete(id); });
    }
    return { response };
  });
  mlDispatchLocks.set(provider, next.catch(() => {}));
  return next.then(({ response }) => response);
}
const mlQueueReady = chrome.storage?.local?.get(['mlParallelLimit', 'mlRouterCooldowns']).then(stored => {
  if (Number.isInteger(stored.mlParallelLimit)) mlRouterQueue.limit = Math.max(1, Math.min(8, stored.mlParallelLimit));
  for (const [scope, value] of Object.entries(stored.mlRouterCooldowns || {})) {
    if ((scope === 'account' || scope === 'gemini' || MLProviders.catalog.openrouter.some(([id]) => id === scope)) && Number.isFinite(value?.until) && value.until > Date.now() && value.until > (mlCooldowns.get(scope)?.until || 0)) mlCooldowns.set(scope, value);
  }
}).catch(() => {});
function mlCooldownError(model, provider = 'openrouter') {
  const scopes = provider === 'gemini' ? ['gemini'] : ['account', model];
  const blocked = scopes.map(scope => mlCooldowns.get(scope)).filter(value => value?.until > Date.now()).sort((a,b) => b.until-a.until)[0];
  if (!blocked) return null;
  const seconds = Math.ceil((blocked.until-Date.now())/1000);
  const message = provider === 'gemini' ? T('pg_keys_cooldown', { provider: 'Gemini' }) :
    T('pg_provider_wait', { scope: blocked.scope === 'account' ? T('pg_scope_account') : T('pg_scope_model'), seconds, model: blocked.model, forModel: model });
  return Object.assign(new Error(message),
    { notSent: true, stopJob: true, code: 'PROVIDER_COOLDOWN', retryAt: blocked.until, cooldownScope: blocked.scope });
}
async function mlRememberCooldown(config, response, data) {
  const hint = response.headers?.get('retry-after'), seconds = Number(hint), delay = Number.isFinite(seconds) && seconds > 0 ? seconds*1000 : Date.parse(hint || '')-Date.now();
  const metadata = data.error?.metadata || {};
  // Unknown 429 origin stays account-wide; never bypass a real account limit.
  const upstream = config.provider === 'openrouter' && typeof metadata.provider_name === 'string' && !metadata.limit_source && !response.headers?.get('x-ratelimit-limit');
  const scope = upstream ? config.model : config.provider === 'gemini' ? 'gemini' : 'account';
  const until = Date.now() + Math.max(1000, Number.isFinite(delay) && delay > 0 ? delay : 30000);
  const previous = mlCooldowns.get(scope);
  const value = { until: Math.max(until, previous?.until || 0), model: config.model, scope: upstream ? 'model' : 'account' };
  mlCooldowns.set(scope,value);
  mlCooldownWrites = mlCooldownWrites.catch(()=>{}).then(async()=>{
    const active = Object.fromEntries([...mlCooldowns].filter(([,v])=>v.until>Date.now()));
    try { await chrome.storage?.local?.set?.({mlRouterCooldowns:active}); } catch { /* In-memory cooldown remains enforced. */ }
  });
  await mlCooldownWrites; return value;
}
function mlEnqueue(config, task, owner) {
  if (config.provider === 'gemini') return enqueueWithRateLimit(() => {
    if (mlRouterQueue.paused.has(owner)) throw Object.assign(new Error(T('panel_paused_abort')), { notSent: true, code: 'JOB_PAUSED' });
    if (mlRouterQueue.isBlocked(owner)) throw Object.assign(new Error(T('panel_scan_stopped')), { notSent: true, stopJob: true, code: 'DISPATCH_STOPPED' });
    return task();
  }, { retry: false });
  if (owner === undefined) { owner = `manual:${++mlManualOwner}`; mlRouterQueue.begin(owner); }
  const policy = MLProviders.routerPolicy(config.model);
  return Promise.resolve(mlQueueReady).then(() => mlRouterQueue.enqueue(owner, timing => {
    const cooldown = mlCooldownError(config.model); if (cooldown) throw cooldown;
    return task(timing);
  }, {lane:config.model, maxConcurrency:policy.maxConcurrency}));
}
async function mlCapabilities(config) {
  const fallback = { maxRegions: config.provider === 'gemini' ? 6 : 12, maxOutputTokens: 8192, contextLength: null, verified: false };
  if (config.provider !== 'openrouter') return fallback;
  const memory = mlCapabilityMemory.get(config.model); if (memory?.expires > Date.now()) return { ...memory.value, maxRegions: mlApplyShrink(config.model, memory.value.maxRegions) };
  if (!mlCapabilityCalls.has(config.model)) mlCapabilityCalls.set(config.model, (async () => {
    const cacheKey = `ml-model-capabilities:v3:${config.model}`, cached = (await chrome.storage.local.get(cacheKey))[cacheKey];
    if (cached?.expires > Date.now()) return cached.value;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`https://openrouter.ai/api/v1/models/${config.model}/endpoints`, { signal: controller.signal });
      if (!response.ok) return fallback;
      const data = await response.json(), listed = data.data?.endpoints;
      if (!Array.isArray(listed) || !listed.length) return fallback;
      const required = MLProviders.routerPolicy(config.model).requiredParameters;
      const endpoints = listed.filter(e => (e.status === undefined || e.status === 0) &&
        (!Array.isArray(e.supported_parameters) || required.every(p => e.supported_parameters.includes(p))));
      if (!endpoints.length) throw Object.assign(new Error(T('pg_model_params_unavailable')), { notSent: true, stopJob: true, code: 'MODEL_PARAMETERS_UNAVAILABLE' });
      const positiveMin = key => endpoints.every(e => Number.isSafeInteger(e[key]) && e[key] > 0) ? Math.min(...endpoints.map(e => e[key])) : null;
      const contextLength = positiveMin('context_length'), completion = positiveMin('max_completion_tokens');
      const maxOutputTokens = completion ? Math.min(16384, completion) : 8192;
      const imageLimit = positiveMin('max_images');
      const maxRegions = Math.max(1, Math.min(MLProviders.routerPolicy(config.model).maxRegions, maxOutputTokens >= 16384 ? 20 : 12, Math.floor(maxOutputTokens / 680), imageLimit || 20,
        contextLength ? Math.floor((contextLength - maxOutputTokens - 65536) / 10000) : 12));
      const value = { maxRegions, maxOutputTokens, contextLength, verified: !!contextLength && !!completion };
      await chrome.storage.local.set({ [cacheKey]: { expires: Date.now() + 86400000, value } }); return value;
    } catch (error) { if (error.code === 'MODEL_PARAMETERS_UNAVAILABLE') throw error; return fallback; } finally { clearTimeout(timer); }
  })());
  const operation = mlCapabilityCalls.get(config.model);
  try {
    const raw = await operation, policy = MLProviders.routerPolicy(config.model);
    const value = {...raw, maxRegions:Math.min(raw.maxRegions,policy.maxRegions), maxPending:Math.min(8,policy.maxConcurrency*2)};
    mlCapabilityMemory.set(config.model, { expires: Date.now() + (value.verified ? 86400000 : 600000), value });
    return { ...value, maxRegions: mlApplyShrink(config.model, value.maxRegions) };
  } finally { if (mlCapabilityCalls.get(config.model) === operation) mlCapabilityCalls.delete(config.model); }
}
async function mlEnsureOffscreen() {
  const url = chrome.runtime.getURL('src/page/offscreen.html');
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (!contexts.length) {
    await chrome.offscreen.createDocument({ url: 'src/page/offscreen.html', reasons: ['BLOBS'], justification: T('pg_offscreen_justification') });
  }
}
async function mlOffscreen(command, payload = {}) {
  const { signal, ...data } = payload;
  // Share the lookup and startup across a batch, then recheck on the next batch.
  mlOffscreenReady ??= mlEnsureOffscreen().finally(() => { mlOffscreenReady = null; });
  await mlOffscreenReady;
  signal?.throwIfAborted();
  const requestId = crypto.randomUUID();
  const cancel = () => chrome.runtime.sendMessage({ target: 'ml-offscreen', command: 'cancel', requestId }).catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  let timer;
  try {
    const response = await Promise.race([
      chrome.runtime.sendMessage({ target: 'ml-offscreen', command, ...data, requestId }),
      new Promise((_, reject) => { timer = setTimeout(() => { cancel(); reject(new Error(T('pg_local_timeout'))); }, command === 'prepare' ? 175000 : 55000); })
    ]);
    if (!response?.ok) throw new Error(response?.error || T('pg_local_no_response'));
    return response.value;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
}
async function mlLocal(message, sender, command) {
  if (typeof message.requestId !== 'string' || message.requestId.length > 80) throw new Error(T('pg_invalid_op_id'));
  const key = `${sender.tab.id}:${message.requestId}`, controller = new AbortController();
  if (mlLocalRequests.has(key)) throw new Error(T('pg_already_running'));
  mlLocalRequests.set(key, controller);
  try {
    return await mlOffscreen(command, { source: message.source, detector: message.detector, report: message.report,
      translations: message.translations, minFont: message.minFont, style: message.style, tabId: sender.tab.id,
      clientRequestId: message.requestId, signal: controller.signal });
  } finally { mlLocalRequests.delete(key); }
}
const ML_GLOSSARY_LIMIT = 6000;
let mlGlossaryWrites = Promise.resolve();

async function mlGlossaryState() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get({ seriesName: '', translationGlossary: '' }),
    chrome.storage.local.get(['seriesGlossaries', 'translationGlossary']),
  ]);
  const series = typeof sync.seriesName === 'string' ? sync.seriesName.trim() : '';
  const bySeries = local.seriesGlossaries && typeof local.seriesGlossaries === 'object' && !Array.isArray(local.seriesGlossaries)
    ? local.seriesGlossaries : {};
  const fallback = local.translationGlossary ?? sync.translationGlossary;
  const glossary = (name = series) => {
    if (name && Object.hasOwn(bySeries, name) && typeof bySeries[name] === 'string') return bySeries[name];
    return name === series && typeof fallback === 'string' ? fallback : '';
  };
  return { series, bySeries, glossary };
}

function mlWriteGlossary(operation) {
  const next = mlGlossaryWrites.then(async () => operation(await mlGlossaryState()));
  mlGlossaryWrites = next.catch(() => {});
  return next;
}

function mlAddGlossaryTerm(message) {
  return mlWriteGlossary(async ({ series, bySeries, glossary }) => {
    if (!series || message.series !== series) throw new Error(T('glossary_series_changed'));
    const term = typeof message.term === 'string' ? message.term.trim().normalize('NFC') : '';
    const translation = typeof message.translation === 'string' ? message.translation.trim() : '';
    if (!term || !translation || term.length > 200 || translation.length > 500 || /[=\r\n]/.test(term) || /[\r\n]/.test(translation)) {
      throw new Error(T('glossary_term_invalid'));
    }
    const current = glossary();
    const lines = current ? current.split(/\r?\n/) : [];
    const matches = lines.flatMap((line, index) => {
      const equals = line.indexOf('=');
      return equals !== -1 && line.slice(0, equals).trim().normalize('NFC') === term
        ? [{ index, translation: line.slice(equals + 1).trim() }] : [];
    });
    if (new Set(matches.map(match => match.translation)).size > 1) throw new Error(T('glossary_edit_conflict'));
    const previous = matches[0]?.translation;
    if (previous === translation) return { status: 'unchanged', series };
    const expected = message.expectedTranslation === null ? undefined : message.expectedTranslation;
    if ((previous !== undefined || expected !== undefined) && expected !== previous) {
      return { status: 'conflict', series, previous: previous ?? null };
    }
    const line = `${term} = ${translation}`;
    if (matches.length) for (const { index } of matches) lines[index] = line;
    else lines.push(line);
    const next = lines.join('\n');
    if (next.length > ML_GLOSSARY_LIMIT) throw new Error(T('glossary_term_limit'));
    await chrome.storage.local.set({ translationGlossary: next, seriesGlossaries: { ...bySeries, [series]: next } });
    return { status: 'saved', series };
  });
}

function mlSaveGlossaryPreferences(message) {
  const { preferences, expectedGlossary } = message;
  if (!preferences || typeof preferences !== 'object' || typeof expectedGlossary !== 'string') throw new Error(T('glossary_term_invalid'));
  const { translationGlossary, seriesName, contentType, localDetector, translationFontSize, translationInstructions, contributorConsent, geminiFallback } = preferences;
  if (typeof seriesName !== 'string' || seriesName.length > 200 || typeof translationGlossary !== 'string') throw new Error(T('glossary_term_invalid'));
  if (translationGlossary.length > ML_GLOSSARY_LIMIT) throw new Error(T('glossary_term_limit'));
  const name = seriesName.trim();
  return mlWriteGlossary(async ({ series, bySeries, glossary }) => {
    const stored = glossary(name);
    const changed = translationGlossary !== expectedGlossary;
    if (changed && stored !== expectedGlossary && stored !== translationGlossary) throw new Error(T('glossary_edit_conflict'));
    const value = changed ? translationGlossary : stored;
    const previous = { translationGlossary: glossary(series), seriesGlossaries: bySeries };
    await chrome.storage.local.set({
      translationGlossary: value,
      seriesGlossaries: name ? { ...bySeries, [name]: value } : bySeries,
    });
    try {
      await chrome.storage.sync.set({ seriesName: name, contentType, localDetector, translationFontSize, translationInstructions, contributorConsent, geminiFallback });
    } catch (error) {
      await chrome.storage.local.set(previous);
      throw error;
    }
    return { series: name, glossary: value };
  });
}

async function mlConfig() {
  await mlGlossaryWrites;
  const [settings, local] = await Promise.all([chrome.storage.sync.get(null), chrome.storage.local.get(['translationGlossary', 'seriesGlossaries'])]);
  const series = typeof settings.seriesName === 'string' ? settings.seriesName.trim() : '';
  const namedGlossary = series && local.seriesGlossaries && Object.hasOwn(local.seriesGlossaries, series) ? local.seriesGlossaries[series] : null;
  const prefs = await MLProviders.modelPreferences();
  const config = MLProviders.settings({ ...settings, translationGlossary: namedGlossary ?? local.translationGlossary ?? settings.translationGlossary }, prefs);
  config.allowed = {
    openrouter: MLProviders.effectiveModels('openrouter', prefs).map(e => e.modelId),
    gemini: MLProviders.effectiveModels('gemini', prefs).map(e => e.modelId),
  };
  return { ...config, batching: await mlCapabilities(config) };
}
function mlWriteModelPrefs(change) {
  const operation = mlModelPrefsWrites.catch(() => {}).then(async () => {
    const prefs = await MLProviders.modelPreferences();
    return change(prefs);
  });
  mlModelPrefsWrites = operation;
  return operation;
}
function mlSetModelsEnabled(provider, modelIds, enable) {
  if (!['gemini', 'openrouter'].includes(provider)) throw new Error(T('err_unknown_provider'));
  if (typeof enable !== 'boolean' || !Array.isArray(modelIds) || modelIds.some(id => typeof id !== 'string')) {
    throw new Error(T('err_model_unsupported'));
  }
  return mlWriteModelPrefs(async prefs => {
    const known = new Set(MLProviders.allModels(provider, prefs).map(m => m.modelId));
    const enabled = new Set(prefs.enabled), disabled = new Set(prefs.disabled || []);
    for (const id of modelIds) {
      if (!known.has(id)) continue;
      const key = `${provider}:${id}`;
      if (enable) { enabled.add(key); disabled.delete(key); }
      else { enabled.delete(key); disabled.add(key); }
    }
    const next = { ...prefs, enabled: [...enabled], disabled: [...disabled] };
    if (!['gemini', 'openrouter'].some(p => MLProviders.effectiveModels(p, next).length)) throw new Error(T('models_keep_one'));
    return MLProviders.saveModelPreferences(next);
  });
}
/* Model catalog refresh: runs in the service worker so raw keys never reach UI pages.
 * Keeps the previous list when every key fails (open failure, like Hera). */
async function mlRefreshModels(provider) {
  if (!['gemini', 'openrouter'].includes(provider)) throw new Error(T('err_unknown_provider'));
  if (mlModelRefreshes.has(provider)) return mlModelRefreshes.get(provider);
  const operation = mlDiscoverModels(provider);
  mlModelRefreshes.set(provider, operation);
  try { return await operation; } finally { mlModelRefreshes.delete(provider); }
}
async function mlDiscoverModels(provider) {
  let keys = [];
  if (typeof MLKeys !== 'undefined' && typeof MLKeys.all === 'function') {
    try { keys = await MLKeys.all(provider); } catch { /* fall through to the no-keys error */ }
  }
  if (!keys.length) throw new Error(T('models_no_keys', { provider }));
  const merged = [], failed = [];
  for (const k of keys) {
    try { merged.push(...await MLProviders.discoverModels(provider, k.key, { sourceKeyId: k.id })); }
    catch { failed.push(k.id); }
  }
  return mlWriteModelPrefs(async prefs => {
    const previous = prefs.models.filter(m => m.provider === provider);
    if (!merged.length) return { ok: false, error: T('models_refresh_failed', { provider }), failed, kept: previous.length };

    const known = new Set(MLProviders.allModels(provider, prefs).map(m => m.modelId));
    const enabled = new Set(prefs.enabled), disabled = new Set(prefs.disabled || []);
    for (const id of known) if (!enabled.has(`${provider}:${id}`)) disabled.add(`${provider}:${id}`);
    const models = prefs.models.filter(m => m.provider !== provider);
    const discovered = new Map();
    for (const model of merged) {
      if (discovered.has(model.modelId)) continue;
      const { sourceKeyId, ...safe } = model;
      discovered.set(model.modelId, safe);
      const key = `${provider}:${model.modelId}`;
      if (!disabled.has(key)) enabled.add(key);
    }
    // An incomplete refresh cannot tell whether an old entry was removed upstream.
    const freshCount = discovered.size;
    if (failed.length) for (const model of previous) if (!discovered.has(model.modelId)) discovered.set(model.modelId, model);
    models.push(...discovered.values());
    const refreshedAt = Date.now();
    await MLProviders.saveModelPreferences({ ...prefs, models, enabled: [...enabled], disabled: [...disabled], refreshedAt: { ...prefs.refreshedAt, [provider]: refreshedAt } });
    return { ok: true, failed, added: freshCount, refreshedAt };
  });
}
async function mlKey(provider) {
  if (typeof MLKeys !== 'undefined') return MLKeys.active(provider);
  if (provider === 'gemini') return getActiveApiKey();
  const stored = await chrome.storage.local.get(['openrouterApiKey']);
  return stored.openrouterApiKey || '';
}
function mlAccessError(config, status, message) {
  let code, advice, actionUrl;
  if (config.provider === 'openrouter' && status === 403 && /(?:18\+\s*age confirmation|age (?:confirmation|verification) (?:is )?required)/i.test(message)) {
    code = 'AGE_CONFIRMATION_REQUIRED';
    advice = T('pg_advice_age');
    actionUrl = 'https://openrouter.ai/settings/preferences';
  } else if (status === 401) {
    code = 'PROVIDER_AUTH_REQUIRED'; advice = T('pg_advice_auth');
  } else if (status === 402) {
    code = 'PROVIDER_CREDIT_REQUIRED'; advice = T('pg_advice_credit');
  } else if (config.provider === 'openrouter' && status === 404 && /(?:paid model training violation|matching your (?:guardrail restrictions and )?data policy|no endpoints.*data policy)/i.test(message)) {
    code = 'PROVIDER_DATA_POLICY_BLOCK'; advice = T('pg_advice_data_policy');
    actionUrl = 'https://openrouter.ai/settings/privacy';
  } else if (status === 429) {
    code = 'PROVIDER_RATE_LIMITED'; advice = T('pg_advice_rate');
  } else if (config.provider === 'openrouter' && status === 404 && /(?:no (?:available )?endpoints|no providers|parameters|routing)/i.test(message)) {
    code = 'MODEL_ENDPOINT_UNAVAILABLE'; advice = T('pg_advice_endpoint');
  } else if (config.provider === 'openrouter' && status === 400 && /(?:thinking|reasoning|response_format|json mode|unsupported.*parameter)/i.test(message)) {
    code = 'MODEL_PARAMETER_REJECTED'; advice = T('pg_advice_params');
  } else return null;
  return Object.assign(new Error(`${config.provider}/${config.model}: HTTP ${status} — ${advice}`), { code, stopJob: true, httpStatus: status, actionUrl });
}
function mlRestoreJob(job) {
  if (!job?.config || job.blocked) return job;
  for (const page of job.pages || []) {
    const match = /HTTP (403|404)/.exec(page.error || ''); if (!match) continue;
    const error = mlAccessError(job.config, Number(match[1]), page.error);
    if (!error) continue;
    job.state = 'blocked'; job.blocked = { error: error.message, code: error.code, actionUrl: error.actionUrl };
    break;
  }
  return job;
}
const mlRetryableStatus = new Set([408, 429, 500, 502, 503, 504]);
function mlCutGeminiLanes() {
  const lanes = globalThis.mlGeminiLanes || 1;
  if (lanes > 1) { globalThis.mlGeminiLanes = Math.max(1, Math.floor(lanes / 2)); globalThis.mlLaneCutUntil = Date.now() + 5 * 60 * 1000; }
}
function mlMarkRetryable(config, error, status) {
  error.retryableStatus = true; error.httpStatus = error.httpStatus || status;
  if (!error.code) error.code = status === 503 ? 'PROVIDER_OVERLOADED' : status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNAVAILABLE';
  if (status === 503 && config.provider === 'gemini') mlCutGeminiLanes();
}
async function mlProviderCall(config, prompt, images, keyOverride, owner, onModel, onSend) {
  const heartbeat = globalThis.setInterval?.(() => chrome.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => {}), 10000);
  try {
    if (config.singleAttempt) return await mlProviderAttempt(config, prompt, images, keyOverride, owner, onSend);
    const tuning = globalThis.mlRetryTuning || {};
    const delays = Array.isArray(tuning.delays) ? tuning.delays : [15000, 30000];
    let current = config, error;
    for (;;) {
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await mlProviderAttempt(current, prompt, images, keyOverride, owner, onSend);
          onModel?.(current.model);
          return result;
        }
        catch (e) {
          error = e; error.attempts = attempt + 1;
          if (!e.retryableStatus || e.httpStatus === 429 || attempt >= delays.length) break;
          await new Promise(resolve => setTimeout(resolve, delays[attempt]));
        }
      }
      // A Gemini overload can move to the next configured model. Other retryable
      // errors require the fallback setting. Rate limits always stop the chain.
      const chainable = current.provider === 'gemini' && error.httpStatus !== 429 &&
        (error.httpStatus === 503 || (current.geminiFallback === true && error.retryableStatus === true));
      const next = chainable ? MLProviders.nextGeminiModel(current.model, await MLProviders.discoveredIds('gemini'), current.allowed?.gemini) : null;
      if (!next) break;
      current = { ...current, model: next };
    }
    if (error.retryableStatus && !error.retryAt) error.retryAt = Date.now() + 60000;
    if (error.attempts > 1) error.message = `${error.message} (${error.attempts} deneme)`;
    throw error;
  } finally { if (heartbeat) globalThis.clearInterval(heartbeat); }
}
async function mlProviderAttempt(config, prompt, images, keyOverride, owner, onSend) {
  let key;
  const timeoutMs = config.provider === 'openrouter' ? MLProviders.routerPolicy(config.model).timeoutMs : 60000;
  const streaming = config.provider === 'openrouter' && Boolean(config.maxOutputTokens);
  const controller = new AbortController();
  let timer = 0, idleTimer = 0, absoluteTimer = 0, idleFired = false, activity;
  let response;
  try {
    const router = config.provider === 'openrouter';
    const body = router ? MLProviders.routerBody(config.model, prompt, images, config.maxOutputTokens || 8192, config.regionsOutput === true, config.allowed?.openrouter)
    : {
      contents: [{ role: 'user', parts: [{ text: prompt }, ...images.flatMap(image => {
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image.dataUrl);
        if (!match) throw new Error(T('pg_invalid_crop'));
        return [{ text: `regionId=${image.regionId || 'manual'}` }, { inlineData: { mimeType: match[1], data: match[2] } }];
      })] }], generationConfig: { maxOutputTokens: 8192,
      ...(config.model.startsWith('gemma') ? { thinkingConfig: { thinkingLevel: 'minimal' } } : { responseMimeType: 'application/json' }) }
    };
    if (router && config.maxOutputTokens) body.stream = true;
    const requestBody = JSON.stringify(body);
    if (new TextEncoder().encode(requestBody).length > 8 * 1024 * 1024) throw Object.assign(new Error(T('pg_batch_too_large')), { notSent: true, stopJob: true, code: 'BATCH_TOO_LARGE' });
    const endpoint = router ? 'https://openrouter.ai/api/v1/chat/completions'
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
    response = await mlDispatchTranslation(config, keyOverride, owner, selectedKey => {
      key = selectedKey;
      if (streaming) {
        activity = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { idleFired = true; controller.abort(); }, timeoutMs); };
        activity();
        absoluteTimer = setTimeout(() => controller.abort(), timeoutMs * 2);
      } else timer = setTimeout(() => controller.abort(), timeoutMs);
      onSend?.();
      return fetch(endpoint, { method: 'POST', signal: controller.signal, redirect: 'error', credentials: 'omit',
        headers: { 'Content-Type': 'application/json', ...(router ? { Authorization: `Bearer ${key}` } : { 'x-goog-api-key': key }) }, body: requestBody });
    });
    let data;
    try {
      data = router && response.headers?.get('content-type')?.includes('text/event-stream') ? await mlReadStream(response, activity) : await response.json();
    } catch (error) {
      if (error.name === 'AbortError' || response.ok || error.httpStatus) {
        if (error.httpStatus && mlRetryableStatus.has(error.httpStatus)) mlMarkRetryable(config, error, error.httpStatus);
        throw error;
      }
      data = {};
    }
    if (!response.ok || data.error) {
      const rawDetail = typeof data.error === 'string' ? data.error : (data.error?.message || '');
      const detail = String(rawDetail || JSON.stringify(data)?.slice(0, 240) || T('pg_generic')).replaceAll(key, '[anahtar]');
      if (data.error?.metadata?.limit_source === 'openrouter_in_flight_budget') throw Object.assign(new Error(T('pg_in_flight_budget')), { stopJob: true, code: 'PROVIDER_IN_FLIGHT_BUDGET', httpStatus: response.status });
      const access = mlAccessError(config, response.status, detail);
      const failure = access || new Error(`${config.provider}/${config.model}: HTTP ${response.status} — ${detail.slice(0, 240)}`);
      failure.providerError = data.error;
      if (mlRetryableStatus.has(response.status)) mlMarkRetryable(config, failure, response.status);
      throw failure;
    }
    const text = router ? data.choices?.[0]?.message?.content
      : data.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('');
    const finish = router ? data.choices?.[0]?.finish_reason : data.candidates?.[0]?.finishReason;
    if (['length', 'MAX_TOKENS'].includes(finish)) throw Object.assign(new Error(T('pg_stream_cut', { finish })), { code: 'PROVIDER_OUTPUT_TRUNCATED', stopJob: true });
    if (['SAFETY', 'content_filter'].includes(finish)) throw new Error(T('pg_unfinished', { finish }));
    if (typeof text !== 'string' || !text.trim()) throw new Error(T('pg_empty_provider'));
    return text;
  } catch (error) {
    if (error.name === 'AbortError') { mlNoteTimeout(config.model, images.length);
      const reason = idleFired ? T('pg_timeout_idle', { seconds: timeoutMs/1000 }) : T('pg_timeout_plain', { seconds: timeoutMs/1000 });
      throw Object.assign(new Error(T('pg_provider_timeout', { provider: config.provider, model: config.model, reason })), { stopJob: true, code: 'PROVIDER_TIMEOUT' }); }
    error.message = (key ? String(error.message).replaceAll(key, '[anahtar]') : String(error.message)).slice(0, 1000);
    const failure = error.httpStatus && !error.code ? mlAccessError(config, error.httpStatus, error.message) || error : error;
    if (error.httpStatus === 429 && response) {
      const cooldown = await mlRememberCooldown(config, response, { error: error.providerError || {} });
      Object.assign(failure, { stopJob: true, retryAt: cooldown.until, cooldownScope: cooldown.scope });
    }
    throw failure;
  } finally { clearTimeout(timer); clearTimeout(idleTimer); clearTimeout(absoluteTimer); }
}
async function mlReadStream(response, onActivity) {
  const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '', content = '', finish, size = 0, doneMarker = false;
  const event = value => {
    const data = value.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n').trim();
    if (!data) return; if (data === '[DONE]') { doneMarker = true; return; }
    let parsed; try { parsed = JSON.parse(data); } catch { throw new Error(T('pg_stream_json')); }
    if (parsed.error) {
      const problem = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || parsed.error.code || 'unknown');
      const error = new Error(T('pg_stream_error', { problem: String(problem) }));
      error.httpStatus = Number.isInteger(parsed.error.code) ? parsed.error.code : undefined;
      error.providerError = parsed.error;
      throw error;
    }
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason === 'error') throw new Error(T('pg_stream_unfinished'));
    if (typeof choice?.delta?.content === 'string') content += choice.delta.content;
    if (choice?.finish_reason) finish = choice.finish_reason;
  };
  try {
    while (!doneMarker) {
      const chunk = await reader.read(); if (chunk.done) break; onActivity?.();
      size += chunk.value.byteLength; if (size > 2 * 1024 * 1024) throw new Error(T('pg_stream_too_large'));
      buffer += decoder.decode(chunk.value, { stream: true }); buffer = buffer.replace(/\r\n/g, '\n');
      let boundary; while (!doneMarker && (boundary = buffer.indexOf('\n\n')) >= 0) { event(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2); }
    }
    if (!doneMarker) { buffer += decoder.decode(); if (buffer.trim()) event(buffer); }
    if (!doneMarker || !finish) throw new Error(T('pg_stream_short'));
    return { choices: [{ finish_reason: finish, message: { content } }] };
  } finally { reader.cancel().catch(() => {}); reader.releaseLock(); }
}
async function mlCheckedConfig(config) {
  if (!['gemini', 'openrouter'].includes(config?.provider) || typeof config.model !== 'string' || !config.model) throw new Error(T('pg_invalid_job_model'));
  const [prefs, consent] = await Promise.all([
    MLProviders.modelPreferences(),
    config.model.endsWith('-contributor') ? chrome.storage.sync.get('contributorConsent') : null
  ]);
  const checked = MLProviders.settings({ translationProvider: config.provider, geminiModel: config.model, openrouterModel: config.model,
    geminiFallback: config.geminiFallback, contributorConsent: consent?.contributorConsent,
    contentType: config.contentType, localDetector: config.localDetector, seriesName: config.series, translationInstructions: config.instructions, translationGlossary: config.glossary }, prefs);
  // Keep the allow-list out of prompts and persistent translation cache identities.
  const allowed = Object.fromEntries(['gemini', 'openrouter'].map(provider =>
    [provider, MLProviders.effectiveModels(provider, prefs).map(model => model.modelId)]));
  return { checked, allowed };
}
async function mlTranslate(message) {
  if (message.jobId) return mlTranslateGroup(message);
  const { config, regions, imageId, context = [] } = message;
  const { checked, allowed } = await mlCheckedConfig(config);
  if (!/^[a-f0-9]{64}$/.test(imageId) || !Array.isArray(regions) || !regions.length || regions.length > 6 ||
      regions.some(r => !r.regionId?.startsWith(`${imageId}:`) || typeof r.crop !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(r.crop) || r.crop.length > 4_000_000)) throw new Error(T('pg_invalid_region'));
  const encoded = new TextEncoder().encode(JSON.stringify({ config: checked, imageId, regions: regions.map(r => r.regionId), context }));
  const key = 'translation-v1:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoded))].map(v => v.toString(16).padStart(2, '0')).join('');
  if (mlCalls.has(key)) return mlCalls.get(key);
  const operation = (async () => {
    const existing = await mlOffscreen('read', { key });
    if (existing?.status === 'done') return { ...existing, cached: true };
    if (existing && !message.retry) {
      // Recognize the known 3.5.1 cached refusal as well as new structured blocks.
      const refusal = mlAccessError(checked, existing.httpStatus || Number(/HTTP (403|404)/.exec(existing.error || '')?.[1] || 0), existing.error || '');
      if (existing.status === 'blocked') throw Object.assign(new Error(existing.error), { code: existing.code, stopJob: true, httpStatus: existing.httpStatus, actionUrl: existing.actionUrl });
      if (refusal) throw refusal;
    }
    if (existing && !message.retry) throw new Error(T('pg_prev_call_open'));
    await mlOffscreen('write', { key, value: { status: 'pending', startedAt: Date.now(), config: checked } });
    try {
      const raw = await mlEnqueue(checked, () => mlProviderCall({ ...checked, allowed }, MLProviders.prompt(checked, regions, context), regions.map(r => ({ regionId: r.regionId, dataUrl: r.crop }))));
      const translated = MLProviders.parse(raw, regions.map(r => r.regionId));
      const result = { status: 'done', config: checked, regions: translated, completedAt: Date.now() };
      await mlOffscreen('write', { key, value: result });
      await incrementTranslationStats().catch(() => {});
      return result;
    } catch (error) {
      await mlOffscreen('write', { key, value: { status: error.stopJob ? 'blocked' : 'uncertain', error: error.message,
        ...(error.stopJob ? { code: error.code, httpStatus: error.httpStatus, actionUrl: error.actionUrl } : {}), config: checked, updatedAt: Date.now() } });
      throw error;
    }
  })();
  mlCalls.set(key, operation);
  try { return await operation; } finally { mlCalls.delete(key); }
}
async function mlDigest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))))].map(v => v.toString(16).padStart(2, '0')).join('');
}
const mlReviewCalls = new Map();
let mlEditWrites = Promise.resolve();
function mlJobLocation(sender) {
  const url = new URL(sender.tab.url); url.hash = '';
  return { url: url.href, key: `ml-page-job:${sender.tab.id}:${url.href}` };
}
async function mlReviewAction(message, sender) {
  const { imageId, regionId, text } = message;
  const reading = message.type === 'ML_REGION_EDITS';
  if (typeof imageId !== 'string' || !/^[a-f0-9]{64}$/.test(imageId) ||
      (!reading && (typeof regionId !== 'string' || regionId.length > 180 || !regionId.startsWith(`${imageId}:`)))) throw new Error(T('pg_invalid_region'));
  const { url, key } = mlJobLocation(sender);
  const saved = (await chrome.storage.local.get(key))[key];
  const page = saved?.pages?.find(item => item.source === message.source && (reading || item.imageId === imageId));
  if (!page || saved.id !== message.jobId) throw new Error(T('panel_image_changed'));
  const editKey = `translation-edits-v1:${await mlDigest({ url, imageId })}`;
  if (reading) {
    const edits = (await mlOffscreen('read', { key: editKey })) || {};
    const editIds = Object.keys(edits);
    if (!editIds.length) return { edits, modelResults: [] };
    const { checked } = await mlCheckedConfig(saved.config);
    const scope = await mlDigest({ checked, context: saved.fixedContext || [] });
    const replies = await Promise.all(editIds.map(id => mlOffscreen('read', { key: `translation-region-v2:${scope}:${id}` })));
    return { edits, modelResults: replies.map(reply => (reply?.status === 'done' ? reply : reply?.previous)?.region).filter(Boolean) };
  }
  if (message.type === 'ML_REGION_EDIT') {
    if (text !== null && (typeof text !== 'string' || !text.trim() || text.length > 10000)) throw new Error(T('err_invalid_result'));
    const write = mlEditWrites.then(async () => {
      const edits = (await mlOffscreen('read', { key: editKey })) || {};
      if (text === null) delete edits[regionId]; else edits[regionId] = text.trim();
      await mlOffscreen('write', { key: editKey, value: edits });
      return edits;
    });
    mlEditWrites = write.catch(() => {});
    return write;
  }
  const { config } = saved, context = saved.fixedContext || [];
  const liveKey = await mlDigest({ url, regionId, config, context });
  if (mlReviewCalls.has(liveKey)) {
    try {
      const result = await mlReviewCalls.get(liveKey);
      return { ...result, timing: { ...result.timing, providerCalls: 0 } };
    } catch (error) {
      throw Object.assign(new Error(error.message), error, { timing: { ...error.timing, providerCalls: 0 } });
    }
  }
  const operation = (async () => {
    const crop = await mlOffscreen('cropDetected', { source: page.source, detector: config.localDetector, imageId, regionId });
    if (!crop) throw new Error(T('review_crop_unavailable'));
    const owner = `review:${crypto.randomUUID()}`;
    mlRouterQueue.begin(owner);
    try {
      return await mlTranslateGroup({ jobId: saved.id, regions: [{ imageId, regionId, crop }], context, owner, retry: true, config }, true);
    } finally {
      mlRouterQueue.begin(owner, true);
    }
  })();
  mlReviewCalls.set(liveKey, operation);
  try { return await operation; } finally { mlReviewCalls.delete(liveKey); }
}
async function mlTranslateGroup(message, singleRegionRetry = false) {
  const { regions, context = [], owner, retry, retryUnreadable } = message;
  if (typeof message.jobId !== 'string' || message.jobId.length > 80) throw new Error(T('pg_invalid_job_id'));
  const { checked, allowed } = await mlCheckedConfig(message.config);
  const caps = await mlCapabilities(checked);
  if (!Array.isArray(regions) || !regions.length || (singleRegionRetry && regions.length !== 1) || regions.length > caps.maxRegions || new Set(regions.map(r => r.regionId)).size !== regions.length ||
    regions.some(r => !/^[a-f0-9]{64}$/.test(r.imageId) || typeof r.regionId !== 'string' || r.regionId.length > 180 || !r.regionId.startsWith(r.imageId + ':') ||
      typeof r.crop !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(r.crop) || r.crop.length > 4_000_000) ||
    !Array.isArray(context) || JSON.stringify(context).length > 50000) throw new Error(T('pg_invalid_batch'));
  const scope = await mlDigest({ checked, context });
  const regionKeys = regions.map(r => `translation-region-v2:${scope}:${r.regionId}`);
  const key = `translation-group-v2:${await mlDigest({ scope, regions: regions.map(r => r.regionId) })}`;
  const reviewRetry = retry === true && retryUnreadable === true;
  const callKey = singleRegionRetry ? `${key}:single` : reviewRetry ? `${key}:review` : key;
  if (mlCalls.has(callKey)) {
    try {
      const result = await mlCalls.get(callKey);
      return { ...result, timing: { ...result.timing, providerCalls: 0 } };
    }
    catch (error) {
      if (!singleRegionRetry && error.notSent && !mlRouterQueue.paused.has(owner) && !mlRouterQueue.isBlocked(owner)) return mlTranslateGroup(message);
      throw Object.assign(new Error(error.message), error, { timing: { ...error.timing, providerCalls: 0 } });
    }
  }
  const previous = [...new Set(regionKeys.map(k => mlRegionCalls.get(k)).filter(Boolean))];
  const operation = (async () => {
    // Attach to overlapping live work before reading persistent state. Regrouping
    // after pause cannot submit an already running region a second time.
    await Promise.allSettled(previous);
    const saved = await Promise.all(regionKeys.map(k => mlOffscreen('read', { key: k })));
    const completed = saved.map(s => s?.status === 'done' ? s : s?.previous);
    const missingIndexes = regions.flatMap((_, i) => {
      const result = completed[i]?.region;
      return singleRegionRetry || !result || (reviewRetry && result.status === 'unreadable' && !result.validationError) ? [i] : [];
    });
    const missing = missingIndexes.map(i => regions[i]);
    const missingIds = new Set(missing.map(region => region.regionId));
    const cachedRegionIds = regions.filter(region => !missingIds.has(region.regionId)).map(region => region.regionId);
    if (!missing.length) return { regions: completed.map(s => s.region), cached: true, groupId: key, timing: { queueMs: 0, providerMs: 0, providerCalls: 0, regions: 0, cachedRegions: regions.length, cachedRegionIds } };
    const unresolved = missingIndexes.map(i => saved[i]);
    if (!retry && unresolved.some(s => ['pending', 'uncertain', 'blocked'].includes(s?.status))) {
      const refusal = unresolved.find(s => s?.code && s.code !== 'PROVIDER_TIMEOUT' && s.code !== 'UNCERTAIN_GROUP');
      throw Object.assign(new Error(refusal?.error || T('pg_uncertain_group')), { stopJob: true, code: refusal?.code || 'UNCERTAIN_GROUP', actionUrl: refusal?.actionUrl, httpStatus: refusal?.httpStatus });
    }
    let queueMs = 0, concurrency = 1, sentAt, dispatched = false, providerCalls = 0;
    const missingKeys = missingIndexes.map(i => regionKeys[i]);
    const reserve = value => missingIndexes.map(i => ({ key: regionKeys[i], value: completed[i] ? { ...value, previous: completed[i] } : value }));
    const prompt = MLProviders.prompt(checked, missing, context);
    if (caps.contextLength && new TextEncoder().encode(prompt).length + missing.length * 10000 + caps.maxOutputTokens > caps.contextLength)
      throw Object.assign(new Error(T('pg_context_limit')), { notSent: true, stopJob: true, code: 'CONTEXT_LIMIT' });
    try {
      const raw = await mlEnqueue(checked, async timing => {
        queueMs = timing?.queueMs || 0; concurrency = timing?.concurrency || 1;
        const pending = { status: 'pending', groupId: key, startedAt: Date.now() };
        try { await mlOffscreen('writeMany', { entries: [{ key, value: { ...pending, owner } }, ...reserve(pending)] }); }
        catch { throw Object.assign(new Error(T('pg_storage_failed')), { notSent: true, stopJob: true, code: 'LOCAL_STORAGE_FAILED' }); }
        sentAt = Date.now(); dispatched = true;
        try {
          const config = { ...checked, allowed, maxOutputTokens: caps.maxOutputTokens, regionsOutput: true, singleAttempt: singleRegionRetry };
          const images = missing.map(r => ({ regionId: r.regionId, dataUrl: r.crop }));
          const onSend = () => { providerCalls++; };
          const raw = await mlProviderCall(config, prompt, images, undefined, owner, undefined, onSend);
          if (singleRegionRetry) {
            const translated = MLProviders.parse(raw, missing.map(r => r.regionId));
            if (translated[0].status !== 'translated' && completed[0]?.region?.status === 'translated') return [completed[0].region];
            return translated;
          }
          return MLProviders.parse(raw, missing.map(r => r.regionId), true);
        } catch (error) { error.stopJob = true; error.code ||= 'UNCERTAIN_GROUP'; throw error; }
      }, owner);
      const translated = raw;
      mlTimeoutShrink.delete(checked.model);
      const translatedById = new Map(translated.map(region => [region.regionId, region]));
      const result = { status: 'done', groupId: key, regions: regions.map((r, i) => translatedById.get(r.regionId) || completed[i]?.region),
        timing: { queueMs, concurrency, providerMs: Date.now() - sentAt, providerCalls, regions: missing.length, cachedRegions: regions.length - missing.length, cachedRegionIds }, completedAt: Date.now() };
      await mlOffscreen('writeMany', { entries: [{ key, value: result }, ...translated.map((region, i) => ({ key: missingKeys[i], value: { status: 'done', region } }))] });
      await incrementTranslationStats().catch(() => {}); return result;
    } catch (error) {
      if (dispatched) {
        error.stopJob = true; error.code ||= 'UNCERTAIN_GROUP';
        const value = { status: 'uncertain', groupId: key, error: error.message, code: error.code, actionUrl: error.actionUrl, httpStatus: error.httpStatus, updatedAt: Date.now() };
        try { await mlOffscreen('writeMany', { entries: [{ key, value }, ...reserve(value)] }); } catch { /* Initial pending reservation still prevents automatic resubmission. */ }
        mlRouterQueue.block(owner);
      }
      error.timing = { queueMs, concurrency, providerMs: sentAt ? Date.now() - sentAt : 0, providerCalls, regions: missing.length, failed: true, notSent: providerCalls === 0 }; throw error;
    }
  })();
  mlCalls.set(callKey, operation);
  // Reservation happens synchronously before another group can overlap it.
  for (const regionKey of regionKeys) mlRegionCalls.set(regionKey, operation);
  try { return await operation; } finally {
    mlCalls.delete(callKey);
    for (const regionKey of regionKeys) if (mlRegionCalls.get(regionKey) === operation) mlRegionCalls.delete(regionKey);
  }
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (typeof message?.type !== 'string' || !message.type.startsWith('ML_') || sender.id !== chrome.runtime.id) return;
  if (message.type.startsWith('ML_KEYS_')) return;
  if (message.type === 'ML_HEARTBEAT') { respond({ ok: true }); return; }
  if (message.type === 'ML_PROGRESS') {
    if (sender.url !== chrome.runtime.getURL('src/page/offscreen.html')) return;
    if (Number.isInteger(message.tabId)) chrome.tabs.sendMessage(message.tabId, { type: 'ML_PAGE_PROGRESS', requestId: message.clientRequestId, text: message.text }).catch(() => {});
    respond({ ok: true }); return;
  }
  const action = async () => {
    if (message.type === 'ML_GLOSSARY_GET' || message.type === 'ML_GLOSSARY_ADD' || message.type === 'ML_GLOSSARY_SAVE_PREFS') {
      const settings = sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL('options/settings.html');
      if (message.type === 'ML_GLOSSARY_SAVE_PREFS') {
        if (!settings) throw new Error(T('pg_unknown_cmd'));
        return mlSaveGlossaryPreferences(message);
      }
      if (!settings && (!sender.tab?.id || sender.frameId !== 0)) throw new Error(T('pg_cmd_manga_only'));
      if (message.type === 'ML_GLOSSARY_ADD') return mlAddGlossaryTerm(message);
      await mlGlossaryWrites;
      const state = await mlGlossaryState();
      const series = settings && typeof message.series === 'string' ? message.series.trim() : state.series;
      return { series, glossary: state.glossary(series) };
    }
    if (message.type === 'ML_CONFIG') return mlConfig();
    if (message.type === 'ML_MODELS_REFRESH' || message.type === 'ML_MODELS_SET_ENABLED') {
      if (sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('options/settings.html')) throw new Error(T('pg_unknown_cmd'));
      if (message.type === 'ML_MODELS_REFRESH') return mlRefreshModels(message.provider);
      return mlSetModelsEnabled(message.provider, message.modelIds, message.enabled);
    }
    if (!sender.tab?.id) throw new Error(T('pg_cmd_manga_only'));
    if (['ML_REGION_EDITS', 'ML_REGION_EDIT', 'ML_RETRY_REGION'].includes(message.type)) return mlReviewAction(message, sender);
    if (message.type === 'ML_JOB_CONTROL') {
      if (typeof message.jobId !== 'string' || message.jobId.length > 80) throw new Error(T('pg_invalid_job_id'));
      const owner = `${sender.tab.id}:${message.jobId}`;
      let batching;
      if (!message.paused && message.config) {
        const {provider,model}=message.config;
        if (!(await MLProviders.isModelAllowed(provider, model))) throw new Error(T('pg_invalid_job_model'));
        batching=await mlCapabilities({provider,model});
      }
      if (message.paused) mlRouterQueue.pause(owner);
      else {
        mlRouterQueue.begin(owner, message.retry === true);
      }
      return batching ? {batching} : true;
    }
    if (message.type === 'ML_CANCEL') { mlLocalRequests.get(`${sender.tab.id}:${message.requestId}`)?.abort(); return true; }
    if (message.type === 'ML_PREPARE') return mlLocal(message, sender, 'prepare');
    if (message.type === 'ML_RENDER') return mlLocal(message, sender, 'render');
    if (message.type === 'ML_TRANSLATE') return mlTranslate({ ...message, owner: `${sender.tab.id}:${message.jobId || 'manual'}` });
    if (message.type === 'ML_JOB_GET' || message.type === 'ML_JOB_SAVE') {
      const { key } = mlJobLocation(sender);
      if (message.type === 'ML_JOB_GET') return mlRestoreJob((await chrome.storage.local.get(key))[key] || null);
      if (!message.job || JSON.stringify(message.job).length > 2_000_000) throw new Error(T('pg_job_too_large'));
      await chrome.storage.local.set({ [key]: message.job }); return true;
    }
    throw new Error(T('pg_unknown_cmd'));
  };
  action().then(value => respond({ ok: true, value })).catch(error => respond({ ok: false, error: error.message,
    timing: error.timing, notSent: error.notSent, retryAt:error.retryAt, cooldownScope:error.cooldownScope, ...(error.stopJob ? { stopJob: true, code: error.code, actionUrl: error.actionUrl } : {}) }));
  return true;
});
