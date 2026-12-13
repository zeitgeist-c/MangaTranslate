import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const sources = await Promise.all(['providers.js', 'page/queue.js', 'page-background.js']
  .map(file => readFile(new URL('../src/' + file, import.meta.url), 'utf8')));

function fixture({ glossary = 'Crown = Taç', series = 'Example' } = {}) {
  const sync = { seriesName: series }, local = {
    translationGlossary: glossary,
    seriesGlossaries: { [series]: glossary, Other: 'Crown = Kraliyet' },
  };
  const get = (data, fields) => {
    if (fields === null) return structuredClone(data);
    if (Array.isArray(fields)) return Object.fromEntries(fields.map(key => [key, structuredClone(data[key])]));
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, structuredClone(data[key] ?? value)]));
  };
  const listeners = [];
  const context = vm.createContext({ T: key => key, setTimeout, clearTimeout, chrome: {
    runtime: { id: 'test', getURL: path => 'chrome-extension://test/' + path, onMessage: { addListener: fn => listeners.push(fn) } },
    storage: {
      sync: { get: async fields => get(sync, fields), set: async patch => Object.assign(sync, structuredClone(patch)) },
      local: { get: async fields => get(local, fields), set: async patch => Object.assign(local, structuredClone(patch)) },
    },
  } });
  sources.forEach(source => vm.runInContext(source, context));
  const settings = { id: 'test', url: 'chrome-extension://test/options/settings.html#preferences/gemini' };
  const reader = { id: 'test', frameId: 0, tab: { id: 42, url: 'https://reader.example/' } };
  const request = (type, data = {}, sender = reader) => new Promise(resolve => {
    assert.equal(listeners.at(-1)({ type, ...data }, sender, resolve), true);
  });
  return { local, sync, context, settings, request, add: data => request('ML_GLOSSARY_ADD', { series, ...data }) };
}

test('reader additions preserve both simultaneous terms and other series', async () => {
  const f = fixture();
  const result = await Promise.all([
    f.add({ term: 'Guard', translation: 'Muhafız' }),
    f.add({ term: 'Sword', translation: 'Kılıç' }),
  ]);
  assert.deepEqual(result.map(reply => reply.value.status), ['saved', 'saved']);
  assert.equal(f.local.seriesGlossaries.Example, 'Crown = Taç\nGuard = Muhafız\nSword = Kılıç');
  assert.equal(f.local.seriesGlossaries.Other, 'Crown = Kraliyet');
  assert.equal((await f.request('ML_GLOSSARY_GET')).value.glossary, f.local.seriesGlossaries.Example);
  assert.equal((await f.context.mlConfig()).glossary, f.local.seriesGlossaries.Example);
});

test('replacing a term requires confirmation of the current value', async () => {
  const f = fixture();
  const replacement = { term: 'Crown', translation: 'Hükümdarlık' };
  assert.equal((await f.add(replacement)).value.previous, 'Taç');
  assert.equal((await f.add({ term: 'Crown', translation: 'Saltanat', expectedTranslation: 'Taç' })).value.status, 'saved');
  assert.equal((await f.add({ ...replacement, expectedTranslation: 'Taç' })).value.previous, 'Saltanat');
  assert.equal(f.local.seriesGlossaries.Example, 'Crown = Saltanat');
});

test('a stale settings edit cannot overwrite a reader save', async () => {
  const f = fixture();
  await f.add({ term: 'Guard', translation: 'Muhafız' });
  const preferences = { seriesName: 'Example', translationGlossary: 'Crown = Krallık' };
  const conflicted = await f.request('ML_GLOSSARY_SAVE_PREFS', { preferences, expectedGlossary: 'Crown = Taç' }, f.settings);
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.error, 'glossary_edit_conflict');
  const saved = await f.request('ML_GLOSSARY_SAVE_PREFS', { preferences: { ...preferences, translationGlossary: 'Crown = Taç' }, expectedGlossary: 'Crown = Taç' }, f.settings);
  assert.equal(saved.value.glossary, 'Crown = Taç\nGuard = Muhafız');
});

test('the glossary rejects overflow and saving to a series that is no longer active', async () => {
  const f = fixture({ glossary: 'x'.repeat(5999) });
  assert.equal((await f.add({ term: 'Hero', translation: 'Kahraman' })).error, 'glossary_term_limit');
  f.sync.seriesName = 'Other';
  assert.equal((await f.add({ term: 'Guard', translation: 'Muhafız' })).error, 'glossary_series_changed');
  assert.equal(f.local.seriesGlossaries.Other, 'Crown = Kraliyet');
});
