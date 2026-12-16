import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = new URL('../', import.meta.url);
const OLD_FREE = 'meta/muse-ember-1.1:free';
const FREE_ID = 'other/vision:free';
const OLD_PAID = 'meta/muse-ember';
const PAID_ID = 'meta/muse-ember-1.1';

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
const FREE_PREFS = () => ({ modelPreferences: { models: [{ provider: 'openrouter', modelId: FREE_ID }], enabled: [`openrouter:${FREE_ID}`], refreshedAt: {}, catalogVersion: 2 } });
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

test('only paid Muse Ember 1.1 survives storage migration and catalog refresh', async () => {
  const ids = [OLD_FREE, OLD_PAID, PAID_ID];
  const models = ids.map(modelId => ({ provider: 'openrouter', modelId }));
  const stored = { ...OR_KEYS(), modelPreferences: { models, enabled: ids.map(id => 'openrouter:' + id), catalogVersion: 2 } };
  const { context: w, writes } = workerFixture(async () => ({ ok: true, json: async () => ({ data: ids.map(id => ({ id })) }) }), stored);
  const P = w.MLProviders;
  const prefs = await P.modelPreferences();
  assert.equal(writes.length, 0);
  assert.equal(prefs.catalogVersion, 3);
  sameJson(prefs.enabled, ['openrouter:' + PAID_ID]);
  assert.equal((await w.mlRefreshModels('openrouter')).ok, true);
  sameJson(stored.modelPreferences.models.map(m => m.modelId), [PAID_ID]);
  const entries = P.allModels('openrouter', stored.modelPreferences);
  sameJson(P.filterModels(entries, 'muse', 'paid').map(m => m.label), ['Muse Ember 1.1']);
  assert.equal(P.filterModels(entries, 'muse', 'free').length, 0);
  for (const id of [OLD_FREE, OLD_PAID]) assert.throws(() => P.routerBody(id, '', [], 10, false, ids));
});

test('old paid selection upgrades, free selection waits for an explicit choice', async () => {
  for (const id of [OLD_PAID, OLD_FREE]) {
    const { P } = providerFixture({ modelPreferences: { models: [], enabled: ['openrouter:' + id, 'openrouter:openai/gpt-6-luna'] } });
    const prefs = await P.modelPreferences();
    assert.ok(prefs.enabled.includes('openrouter:' + PAID_ID));
    const raw = { translationProvider: 'openrouter', openrouterModel: id };
    if (id === OLD_FREE) {
      assert.throws(() => P.settings(raw, prefs));
      assert.equal(P.migrate(raw, prefs).model, null);
    } else {
      assert.equal(P.settings(raw, prefs).model, PAID_ID);
      assert.equal(P.migrate(raw, prefs).model, PAID_ID);
    }
  }
});

test('disabled Muse stays disabled after upgrade and discovery', async () => {
  const stored = { ...OR_KEYS(), modelPreferences: { models: [], enabled: ['openrouter:' + OLD_PAID],
    disabled: ['openrouter:' + PAID_ID, 'openrouter:' + OLD_FREE], catalogVersion: 2 } };
  const { context: w } = workerFixture(async () => ({ ok: true, json: async () => ({ data: [{ id: PAID_ID }, { id: FREE_ID }] }) }), stored);
  assert.equal((await w.mlRefreshModels('openrouter')).ok, true);
  sameJson(stored.modelPreferences.enabled, ['openrouter:' + FREE_ID]);
  sameJson(stored.modelPreferences.disabled.filter(id => id.includes('muse')), ['openrouter:' + PAID_ID]);
});

test('a free request carries the exact :free identity and zero price ceilings', () => {
  const { P } = providerFixture();
  const imgs = [{ regionId: 'r1', dataUrl: 'data:image/png;base64,AAAA' }];
  const body = P.routerBody(FREE_ID, 'Translate', imgs, 8192, false, [FREE_ID]);
  assert.equal(body.model, FREE_ID, 'exact free identity on the wire');
  sameJson(body.provider.max_price, { prompt: 0, completion: 0, image: 0, request: 0 });
  assert.equal(body.provider.allow_fallbacks, false);
  assert.equal(body.provider.require_parameters, true);
  assert.equal(body.reasoning, undefined, 'no reasoning override');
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
    }, { ...OR_KEYS(), ...FREE_PREFS() });
    /* 429 retries stay on the same model identity for the whole job. */
    vm.runInContext('globalThis.mlRetryTuning = { delays: [1, 1], maxWait: 5 };', context);
    const config = { provider: 'openrouter', model: FREE_ID, allowed: { openrouter: [FREE_ID] } };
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
