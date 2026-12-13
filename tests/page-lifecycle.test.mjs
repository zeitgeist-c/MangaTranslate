import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
const i18nSources = await Promise.all(['i18n.js','i18n-strings-all.js'].map(x=>readFile(new URL('../src/'+x,import.meta.url),'utf8')));
const source = await readFile(new URL('../src/page-content.js', import.meta.url), 'utf8');
const flush = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
function fixture({ blocked = false, oldVersion, review = false, cooldown = false } = {}) {
  const buttons = new Map(), messages = [], pending = [], timers = new Map(), scrolls = [];
  let listener, status, timerId = 0, now = Date.now();
  class FixtureDate extends Date { static now() { return now; } }
  const node = tag => ({ dataset: {}, style: {}, attributes: {}, isConnected: true, textContent: '',
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    replaceChildren() {},
    append(...children) { for (const child of children) { if (child.tag === 'button') buttons.set(child.textContent, child); if (child.tag === 'p' && child.attributes.role === 'status') status = child; } },
    tag, setAttribute(key, value) { this.attributes[key] = value; },
    scrollIntoView(options) { scrolls.push({ node: this, options }); },
    attachShadow() { return node('shadow'); }, remove() { this.isConnected = false; } });
  const config = { processingVersion: 'page-v6', localDetector: 'fast', provider: 'openrouter', model: 'synthetic', batching: { maxRegions: 1 } };
  let saved = { config: oldVersion ? {...config,processingVersion:oldVersion} : config, pages: [{ source: 'https://fixture/image.png', state: 'queued' }, ...(blocked ? [{ source: 'https://fixture/second.png', state: 'queued' }] : [])], context: [] };
  const image = { ...node('img'), currentSrc: 'https://fixture/image.png', naturalWidth: 900, naturalHeight: 1000,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 1000 }) };
  const issue = { regionId: 'r1', textBox: [20, 800, 150, 860], reason: 'unreadable_or_pending' };
  const context = vm.createContext({ AbortController, DOMException, structuredClone, crypto: webcrypto, URL, console, performance, TextEncoder, Date: FixtureDate,
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; }, clearTimeout(id) { timers.delete(id); },
    document: { createElement: node, createTextNode: text => ({ tag: '#text', textContent: text }), images: [image], documentElement: node('html') },
    window: { addEventListener() {} }, innerHeight: 700, scrollX: 0, scrollY: 0,
    getComputedStyle: () => ({ transform: 'none', objectFit: 'fill', objectPosition: '50% 50%',
      borderTopWidth: '0px', borderLeftWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px',
      paddingTop: '0px', paddingLeft: '0px', paddingRight: '0px', paddingBottom: '0px' }),
    MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} },
    chrome: { storage: { sync: { get: async () => ({ enabled: true, uiLanguage: 'tr' }) } }, runtime: {
      onMessage: { addListener(fn) { listener = fn; } }, sendMessage(message) {
        messages.push(message);
        if (message.type === 'ML_CONFIG') return Promise.resolve({ ok: true, value: config });
        if (message.type === 'ML_JOB_GET') return Promise.resolve({ ok: true, value: saved });
        if (message.type === 'ML_JOB_SAVE') { saved = structuredClone(message.job); return Promise.resolve({ ok: true }); }
        if (message.type === 'ML_JOB_CONTROL') return Promise.resolve({ok:true});
        if (message.type === 'ML_CANCEL') return Promise.resolve({ ok: true });
        if (message.type === 'ML_PREPARE') return new Promise(resolve => pending.push({ message, resolve }));
        if (message.type === 'ML_TRANSLATE') {
          if (review) return Promise.resolve({ ok: true, value: { regions: [{ regionId: 'r1', status: 'unreadable' }] } });
          if (cooldown) return Promise.resolve({ ok: false, error: 'Kota dolu', code: 'PROVIDER_RATE_LIMITED', stopJob: true, retryAt: now + 30000 });
          return Promise.resolve({ ok: false, error: 'OpenRouter hesabında 18+ yaş onayı gerekiyor.', code: 'AGE_CONFIRMATION_REQUIRED', stopJob: true, actionUrl: 'https://openrouter.ai/settings/preferences' });
        }
        if (message.type === 'ML_RENDER' && review) return Promise.resolve({ ok: true, value: { issues: [issue], patches: [] } });
        if (message.type === 'ML_RENDER') return Promise.reject(new Error('fixture render must not run'));
        throw new Error(message.type);
      }
    } }
  });
  i18nSources.forEach(s=>vm.runInContext(s,context));
  vm.runInContext(source, context);
  vm.runInContext("MLI18N.__testLang('tr')", context);
  return { buttons, messages, pending, timers, scrolls, get saved() { return saved; }, get text() { return status.textContent; },
    advance(ms) { now += ms; },
    async finishDetection() {
      pending[0].resolve({ ok: true, value: { width: 900, height: 1000, imageId: 'a'.repeat(64),
        regions: [{ regionId: issue.regionId, textBox: issue.textBox, crop: 'data:image/png;base64,AAAA', bubbleId: 'b1' }] } });
      await flush();
    },
    async start() { listener({ type: 'START_PAGE_TRANSLATION', resume: true }, {}, () => {}); await flush(); },
    async click(label) { buttons.get(label).onclick(); await flush(); },
    progress(data) { listener({ type: 'ML_PAGE_PROGRESS', ...data }, {}, () => {}); } };
}
test('pause releases a pending request and a single resume click starts again', async () => {
  const f = fixture(); await f.start(); assert.equal(f.pending.length, 1);
  await f.click('Duraklat'); await f.click('Devam et');
  assert.equal(f.pending.length, 2, 'resume must not remain blocked by a never-resolving request');
  assert.ok(f.messages.some(m => m.type === 'ML_CANCEL'));
  f.pending[0].resolve({ ok: true, value: { width: 900, height: 1000, regions: [] } }); await flush();
  assert.equal(f.saved.pages[0].state, 'detecting', 'late completion must not change the resumed job');
  await f.click('Duraklat'); assert.equal(f.timers.size, 0);
});
test('account refusal stops at the first affected image and preserves the remaining queue', async () => {
  const f = fixture({ blocked: true }); await f.start();
  f.pending[0].resolve({ ok: true, value: { width: 900, height: 1000, imageId: 'a'.repeat(64),
    regions: [{ regionId: 'r1', crop: 'data:image/png;base64,AAAA', bubbleId: 'b1' }] } }); await flush();
  assert.equal(f.saved.state, 'blocked'); assert.equal(f.saved.pages[1].state, 'queued');
  assert.equal(f.pending.length, 1); assert.match(f.text, /yaş onayı/);
  assert.doesNotMatch(f.text, /Tarama bitti/);
  await f.click('Devam et'); assert.equal(f.pending.length, 1, 'ordinary resume must not retry a blocked account');
  await f.click('Hatalıları yeniden dene'); assert.equal(f.pending.length, 2);
  assert.equal(f.saved.blocked, undefined); await f.click('Duraklat');
});
test('a missing local reply times out, records the error and releases the controls', async () => {
  const f = fixture(); await f.start();
  const watchdog = [...f.timers.values()].find(t => t.ms === 180000);
  assert.ok(watchdog, 'local processing requires a finite watchdog'); watchdog.fn(); await flush();
  assert.equal(f.saved.state, 'finished'); assert.equal(f.saved.pages[0].state, 'error');
  assert.match(f.text, /hata/);
  await f.click('Hatalıları yeniden dene'); assert.equal(f.pending.length, 2); await f.click('Duraklat');
});
test('stale progress cannot overwrite the paused or resumed operation', async () => {
  const f = fixture(); await f.start(); const oldId = f.pending[0].message.requestId;
  await f.click('Duraklat'); const paused = f.text;
  f.progress({ requestId: oldId, text: 'STALE' }); assert.equal(f.text, paused);
  await f.click('Devam et'); const resumed = f.text;
  f.progress({ requestId: oldId, text: 'STALE' }); assert.equal(f.text, resumed);
  f.progress({ requestId: f.pending[1].message.requestId, text: 'CURRENT' }); assert.equal(f.text, 'CURRENT');
  await f.click('Duraklat');
});
test('3.7 jobs require a new scan without deleting results or submitting a provider call',async()=>{
  const f=fixture({oldVersion:'page-v5'});await f.start();assert.match(f.text,/İşleme sürümü değişti/);assert.equal(f.pending.length,0);assert.equal(f.saved.config.processingVersion,'page-v5');assert.equal(f.messages.filter(m=>m.type==='ML_TRANSLATE').length,0);
});

test('the review checklist scrolls to the selected problem without re-requesting translation', async () => {
  const f = fixture({ review: true });
  await f.start();
  await f.finishDetection();
  assert.equal(f.saved.state, 'finished');
  await f.click('Kontrol listesi');
  await f.click('Görsel 1 · y=800: Metin okunamadı');
  assert.equal(f.scrolls.length, 1);
  assert.equal(f.scrolls[0].options.block, 'center');
  assert.equal(f.scrolls[0].node.style.outline, '2px solid #ff9b40');
  assert.equal(f.messages.filter(m => m.type === 'ML_TRANSLATE').length, 1);
  await f.click('Kapat');
  assert.equal(f.saved.state, 'finished');
  assert.ok(!f.messages.some(m => m.type === 'ML_JOB_CONTROL' && m.paused));
});

test('opening the checklist keeps cooldown and retry scheduling active', async () => {
  const f = fixture({ cooldown: true });
  await f.start();
  await f.finishDetection();
  assert.equal(f.saved.state, 'blocked');
  const pendingRetry = [...f.timers.keys()];
  assert.ok(pendingRetry.length);
  await f.click('Kontrol listesi');
  assert.match(f.text, /Kota dolu/);
  assert.deepEqual([...f.timers.keys()], pendingRetry);
  await f.click('Kapat');
  assert.equal(f.timers.size, 0);
  assert.equal(f.saved.state, 'paused');
  await f.start();
  assert.equal(f.saved.state, 'blocked');
  const [id, retry] = [...f.timers].find(([, timer]) => timer.ms === 30000);
  f.timers.delete(id);
  f.advance(30000);
  retry.fn();
  await flush();
  assert.equal(f.pending.length, 2);
  await f.click('Kapat');
});
