import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = new URL('../', import.meta.url);
const FREE_ID = 'meta/muse-ember-1.1:free';
const PAID_ID = 'meta/muse-ember';

const providerSources = await Promise.all(
  ['i18n.js', 'i18n-strings-all.js', 'providers.js'].map(x => readFile(new URL(`src/${x}`, root), 'utf8'))
);
const workerSources = await Promise.all(
  ['i18n.js', 'i18n-strings-all.js', 'providers.js', 'keys.js', 'page/queue.js', 'page-background.js']
    .map(x => readFile(new URL(`src/${x}`, root), 'utf8'))
);

/* Providers-only fixture: one stored pref set, one observed storage write log. */
function providerFixture(stored = {}) {
  const writes = [];
  const context = vm.createContext({
    crypto: webcrypto, TextEncoder, AbortController, AbortSignal, setTimeout, clearTimeout, console, URL,
    chrome: {
      runtime: { id: 'test-id', onMessage: { addListener() {} } },
      storage: {
        sync: { get: async () => ({}), set: async () => {} },
        local: {
          get: async key => Array.isArray(key) ? Object.fromEntries(key.map(k => [k, stored[k]])) : ({ [key]: stored[key] }),
          set: async patch => { writes.push(patch); Object.assign(stored, patch); },
        },
      },
    },
  });
  providerSources.forEach(s => vm.runInContext(s, context));
  vm.runInContext("MLI18N.__testLang('tr')", context);
  return { context, stored, writes, P: context.MLProviders };
}

/* Worker fixture: model catalog refresh and provider calls with a fake fetch. */
const FREE_PREFS = () => ({ models: [], enabled: [`openrouter:${FREE_ID}`], refreshedAt: {}, catalogVersion: 2 });
const OR_KEYS = () => ({ openrouterApiKeys: [{ id: 'k1', key: 'RKEY', label: 'R', isActive: true }], activeOpenrouterApiKeyId: 'k1' });
/* vm-realm objects fail deepStrictEqual on prototypes; compare via JSON. */
const sameJson = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b);

function workerFixture(fetchImpl, stored = {}) {
  const calls = [], writes = [];
  const context = vm.createContext({
    crypto: webcrypto, TextEncoder, AbortController, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, console, URL, Response,
    fetch: fetchImpl,
    chrome: {
      runtime: { id: 'test-id', onMessage: { addListener() {} } },
      storage: {
        sync: { get: async () => ({}), set: async () => {} },
        local: {
          get: async key => Array.isArray(key) ? Object.fromEntries(key.map(k => [k, stored[k]])) : ({ [key]: stored[key] }),
          set: async patch => { writes.push(patch); Object.assign(stored, patch); },
        },
      },
    },
    enqueueWithRateLimit: async fn => fn(),
    incrementTranslationStats: async () => {},
  });
  workerSources.forEach(s => vm.runInContext(s, context));
  vm.runInContext("MLI18N.__testLang('tr')", context);
  return { context, stored, writes, calls };
}

test('the free Muse Ember row sits directly under the paid one and is flagged free', () => {
  const { P } = providerFixture();
  const ids = P.catalog.openrouter.map(([id]) => id);
  const paidAt = ids.indexOf(PAID_ID);
  assert.ok(paidAt >= 0, 'paid Muse Ember stays in the catalog');
  assert.equal(ids[paidAt + 1], FREE_ID, 'free row is the next catalog entry');
  const entries = P.allModels('openrouter', P.defaultPrefs());
  const free = entries.filter(e => e.modelId === FREE_ID);
  assert.equal(free.length, 1);
  assert.equal(free[0].label, 'Muse Ember 1.1 (Free)');
  assert.equal(free[0].free, true);
  assert.equal(P.isFreeModel(free[0]), true);
  assert.equal(P.isPaidModel(free[0]), false);
  const paid = entries.find(e => e.modelId === PAID_ID);
  assert.equal(paid.free, false);
  assert.equal(P.isPaidModel(paid), true);
  assert.equal(P.filterModels(entries, '', 'free').filter(e => e.modelId === FREE_ID).length, 1);
  assert.equal(P.filterModels(entries, '', 'paid').filter(e => e.modelId === FREE_ID).length, 0);
});

test('reading an older catalog exposes new rows without writing over a settings update', async () => {
  const stored = { modelPreferences: {
    models: [], enabled: ['openrouter:openai/gpt-6-luna', 'openrouter:google/gemma-4-26b-a4b-it', `openrouter:${PAID_ID}`],
    refreshedAt: { openrouter: 1700000000000 } } };
  const { context, writes } = providerFixture(stored);
  const prefs = await context.MLProviders.modelPreferences();
  assert.ok(prefs.enabled.includes(`openrouter:${FREE_ID}`), 'new option is visible in an existing install');
  assert.ok(prefs.enabled.includes(`openrouter:${PAID_ID}`), 'paid row stays enabled');
  assert.ok(prefs.enabled.includes('openrouter:openai/gpt-6-luna'));
  assert.equal(prefs.catalogVersion, 2);
  assert.equal(writes.length, 0, 'only an explicit preference mutation persists migration');
  const again = await context.MLProviders.modelPreferences();
  assert.deepEqual(again.enabled, prefs.enabled, 'migration is idempotent');
  assert.equal(again.catalogVersion, 2);
});

test('a static row the owner switched off is never re-enabled by migration or by discovery', async () => {
  const stored = { modelPreferences: {
    models: [], enabled: ['openrouter:openai/gpt-6-luna', `openrouter:${PAID_ID}`],
    refreshedAt: {}, catalogVersion: 2 } };
  const { context } = providerFixture(stored);
  const prefs = await context.MLProviders.modelPreferences();
  assert.ok(!prefs.enabled.includes(`openrouter:${FREE_ID}`), 'disabled row stays off');

  const pages = [{ data: [
    { id: FREE_ID, name: 'Muse Ember 1.1 (free)', architecture: { input_modalities: ['image', 'text'] }, pricing: { prompt: '0', completion: '0' } },
    { id: 'other/model', name: 'Other', architecture: { input_modalities: ['image', 'text'] }, pricing: { prompt: '0.001', completion: '0.002' } },
  ] }];
  let n = 0;
  const { context: worker, stored: workerStored } = workerFixture(async () => ({ ok: true, json: async () => pages[Math.min(n++, pages.length - 1)] }), stored);
  workerStored.openrouterApiKeys = [{ id: 'k1', key: 'RKEY', label: 'R', isActive: true }];
  workerStored.activeOpenrouterApiKeyId = 'k1';
  const result = await worker.mlRefreshModels('openrouter');
  assert.equal(result.ok, true);
  const after = workerStored.modelPreferences;
  assert.ok(!after.enabled.includes(`openrouter:${FREE_ID}`), 'discovery does not re-enable a disabled static row');
  assert.ok(after.enabled.includes('openrouter:other/model'), 'newly discovered models stay enabled');
  assert.equal(after.catalogVersion, 2, 'refresh preserves the catalog version');
});

test('discovery never duplicates the static free row in the visible list', () => {
  const { P } = providerFixture();
  const prefs = { ...P.defaultPrefs(), models: [
    { provider: 'openrouter', modelId: FREE_ID, label: 'Muse Ember 1.1 (free)', free: true, image: true },
    { provider: 'openrouter', modelId: 'other/model', label: 'Other', free: false, image: true },
  ] };
  const visible = P.effectiveModels('openrouter', prefs);
  assert.equal(visible.filter(e => e.modelId === FREE_ID).length, 1);
  const entry = visible.find(e => e.modelId === FREE_ID);
  assert.equal(entry.source, 'static');
  assert.equal(entry.label, 'Muse Ember 1.1 (Free)');
  assert.equal(P.allModels('openrouter', prefs).filter(e => e.modelId === FREE_ID).length, 1);
});

test('a free request carries the exact :free identity and zero price ceilings', () => {
  const { P } = providerFixture();
  const imgs = [{ regionId: 'r1', dataUrl: 'data:image/png;base64,AAAA' }];
  const body = P.routerBody(FREE_ID, 'Translate', imgs, 8192, false);
  assert.equal(body.model, FREE_ID, 'exact free identity on the wire');
  sameJson(body.provider.max_price, { prompt: 0, completion: 0, image: 0, request: 0 });
  assert.equal(body.provider.allow_fallbacks, false);
  assert.equal(body.provider.require_parameters, true);
  assert.equal(body.reasoning, undefined, 'free row keeps the Muse Ember reasoning policy untouched');
  const paidBody = P.routerBody(PAID_ID, 'Translate', imgs, 8192, false);
  assert.equal(paidBody.model, PAID_ID);
  assert.equal(paidBody.provider.max_price, undefined, 'paid requests keep their normal routing');
});

test('the worker sends the free identity for single and full page work', async () => {
  const calls = [];
  const { context, stored } = workerFixture(async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }) };
  });
  Object.assign(stored, FREE_PREFS(), OR_KEYS());
  vm.runInContext(`chrome.storage.sync.get = async () => ({ translationProvider: 'openrouter', openrouterModel: '${FREE_ID}' });`, context);
  const config = await context.mlConfig();
  assert.equal(config.model, FREE_ID);
  assert.ok(config.allowed.openrouter.includes(FREE_ID));
  await context.mlProviderCall(config, 'Translate', [{ regionId: 'r1', dataUrl: 'data:image/png;base64,AAAA' }]);
  assert.equal(calls.at(-1).body.model, FREE_ID);
  sameJson(calls.at(-1).body.provider.max_price, { prompt: 0, completion: 0, image: 0, request: 0 });
});

test('quota, access and compatibility errors on the free model never start a paid request', async () => {
  const cases = [
    { status: 429, message: 'Rate limit exceeded', code: 'PROVIDER_RATE_LIMITED' },
    { status: 402, message: 'This model requires a credit balance', code: 'PROVIDER_CREDIT_REQUIRED' },
    { status: 403, message: 'This model requires you to complete the following before use: 18+ age confirmation. Confirm at https://openrouter.ai/settings/preferences.', code: 'AGE_CONFIRMATION_REQUIRED' },
    { status: 404, message: 'No endpoints found that support all requested parameters', code: 'MODEL_ENDPOINT_UNAVAILABLE' },
  ];
  for (const item of cases) {
    const calls = [];
    const { context, stored } = workerFixture(async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: false, status: item.status, json: async () => ({ error: { message: item.message } }) };
    }, { ...OR_KEYS() });
    /* 429 retries stay on the same model identity for the whole job. */
    vm.runInContext('globalThis.mlRetryTuning = { delays: [1, 1], maxWait: 5 };', context);
    const config = { provider: 'openrouter', model: FREE_ID };
    await assert.rejects(context.mlProviderCall(config, 'Translate', [{ regionId: 'r1', dataUrl: 'data:image/png;base64,AAAA' }]),
      error => error.code === item.code && error.message.includes(FREE_ID));
    assert.ok(calls.length >= 1, 'the free model was actually attempted');
    for (const call of calls) {
      assert.equal(call.body.model, FREE_ID, 'no request leaves the free identity');
      sameJson(call.body.provider.max_price, { prompt: 0, completion: 0, image: 0, request: 0 });
    }
    assert.ok(!calls.some(call => call.body.model === PAID_ID || call.body.model === 'openai/gpt-6-luna'));
  }
});

test('a failed free job keeps the chosen model selected', async () => {
  const { context, stored } = workerFixture(async () => ({
    ok: false, status: 429, json: async () => ({ error: { message: 'Rate limit exceeded' } }) }));
  Object.assign(stored, FREE_PREFS(), OR_KEYS());
  vm.runInContext(`chrome.storage.sync.get = async () => ({ translationProvider: 'openrouter', openrouterModel: '${FREE_ID}' });`, context);
  vm.runInContext('globalThis.mlRetryTuning = { delays: [1, 1], maxWait: 5 };', context);
  const config = await context.mlConfig();
  await assert.rejects(context.mlProviderCall(config, 'Translate', [{ regionId: 'r1', dataUrl: 'data:image/png;base64,AAAA' }]),
    error => error.code === 'PROVIDER_RATE_LIMITED');
  const prefs = await context.MLProviders.modelPreferences();
  assert.ok(prefs.enabled.includes(`openrouter:${FREE_ID}`), 'selection survives the error');
  assert.equal(context.MLProviders.migrate({ translationProvider: 'openrouter', openrouterModel: FREE_ID }, prefs).migrated, false);
});
