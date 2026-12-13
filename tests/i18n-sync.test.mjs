import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// AUD-MANGA-001: dil degisimi tum acik yuzeylere yayilmali.
// MLI18N.onChange aboneligi + watchStorage storage senkronu.
const sources = await Promise.all(
  ['i18n.js', 'i18n-strings-all.js'].map(x => readFile(new URL('../src/' + x, import.meta.url), 'utf8'))
);

function fixture() {
  const data = {};
  const listeners = [];
  const context = vm.createContext({
    chrome: {
      storage: {
        sync: {
          get: async (keys) => ({ ...keys, ...data }),
          set: async (patch) => { Object.assign(data, patch); },
        },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
    },
  });
  sources.forEach(s => vm.runInContext(s, context));
  vm.runInContext('MLI18N.watchStorage()', context);
  return {
    context, data, listeners,
    fire(changes) { listeners.forEach(fn => fn(changes, 'sync')); },
    lang() { return vm.runInContext('MLI18N.lang', context); },
  };
}

test('setting a language persists before notifying subscribers', async () => {
  const f = fixture();
  // dogrudan cagir: onChange kaydi context icinde yapilir
  await vm.runInContext('globalThis.__seen = []; MLI18N.onChange(l => globalThis.__seen.push(l)); MLI18N.set("de");', f.context);
  const seenIn = vm.runInContext('globalThis.__seen', f.context);
  assert.deepEqual([...seenIn], ['de']);
  assert.equal(f.data.uiLanguage, 'de');
});

test('storage degisimi dili gunceller ve bildirir', () => {
  const f = fixture();
  vm.runInContext('globalThis.__seen = []; MLI18N.onChange(l => globalThis.__seen.push(l));', f.context);
  f.fire({ uiLanguage: { newValue: 'ja' } });
  assert.equal(f.lang(), 'ja');
  const seenIn = vm.runInContext('globalThis.__seen', f.context);
  assert.deepEqual([...seenIn], ['ja']);
});

test('bilinmeyen kod ingilizceye duser', async () => {
  const f = fixture();
  await vm.runInContext('MLI18N.set("xx")', f.context);
  assert.equal(f.lang(), 'en');
});

test('a failed language write leaves the displayed language unchanged', async () => {
  const f = fixture();
  f.context.chrome.storage.sync.set = async () => { throw new Error('quota exceeded'); };
  await assert.rejects(vm.runInContext('MLI18N.set("de")', f.context), /quota exceeded/);
  assert.equal(f.lang(), 'en');
});

test('an in-flight storage read cannot overwrite a newer language event', async () => {
  const f = fixture();
  let finishRead;
  f.context.chrome.storage.sync.get = () => new Promise(resolve => { finishRead = resolve; });
  const reading = vm.runInContext('MLI18N.get()', f.context);
  f.fire({ uiLanguage: { newValue: 'ja' } });
  finishRead({ uiLanguage: 'de' });
  assert.equal(await reading, 'ja');
});
