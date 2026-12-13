import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// AUD-MANGA-002: 13-dil sozlesmesi — her dil EN anahtar kumesini eksiksiz tasimali.
// src/i18n.js:7 "release gate fails on missing" iddiasinin testi.
const sources = await Promise.all(
  ['i18n.js', 'i18n-strings-all.js'].map(x => readFile(new URL('../src/' + x, import.meta.url), 'utf8'))
);

function strings() {
  const context = vm.createContext({});
  sources.forEach(s => vm.runInContext(s, context));
  return vm.runInContext('MLI18N.STRINGS', context);
}

test('tum diller EN anahtar kumesini eksiksiz tasir', () => {
  const STRINGS = strings();
  const expected = Object.keys(STRINGS.en);
  assert.ok(expected.length > 0, 'EN sozlugu bos olmamali');
  for (const [code, table] of Object.entries(STRINGS)) {
    if (code === 'en') continue;
    const missing = expected.filter(k => !Object.hasOwn(table, k));
    assert.deepEqual(missing, [], `${code} dilinde eksik anahtarlar`);
  }
});
