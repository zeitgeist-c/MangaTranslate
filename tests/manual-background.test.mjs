import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/background.js', import.meta.url), 'utf8');
const dataUrl = 'data:image/jpeg;base64,AAAA';

function fixture() {
  const activeListeners = new Set();
  const tab = { id: 1, windowId: 2, active: true };
  const sender = { id: 'extension', frameId: 0, tab };
  let listener, stats;
  const context = vm.createContext({
    console,
    T: key => key,
    chrome: {
      runtime: {
        id: sender.id,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener: fn => { listener = fn; } },
      },
      alarms: { onAlarm: { addListener() {} } },
      storage: {
        session: { get: async () => ({}) },
        local: {
          get: async () => ({ translationStats: structuredClone(stats) }),
          set: async patch => { stats = structuredClone(patch.translationStats); },
        },
      },
      tabs: {
        get: async id => { assert.equal(id, tab.id); return tab; },
        captureVisibleTab: async windowId => { assert.equal(windowId, tab.windowId); return dataUrl; },
        onActivated: {
          addListener: fn => activeListeners.add(fn),
          removeListener: fn => activeListeners.delete(fn),
        },
      },
    },
  });
  vm.runInContext(source, context);
  const send = message => new Promise(resolve => {
    assert.equal(listener(message, sender, resolve), true);
  });
  return { context, tab, send, capture: () => send({ type: 'CAPTURE_TAB' }), activeListeners };
}

test('captures the requesting tab while it stays active', async () => {
  const f = fixture();
  assert.equal((await f.capture()).dataUrl, dataUrl);
  assert.equal(f.activeListeners.size, 0);
});

test('changing tabs during capture discards the image even if the original tab is active again', async () => {
  const f = fixture();
  f.context.chrome.tabs.captureVisibleTab = async () => {
    for (const fn of f.activeListeners) fn({ windowId: f.tab.windowId, tabId: 3 });
    return dataUrl;
  };
  assert.equal((await f.capture()).dataUrl, null);
  assert.equal(f.activeListeners.size, 0);
});

test('simultaneous translation counts remain cumulative and a failed write can be retried', async () => {
  const { context } = fixture();
  const { local } = context.chrome.storage;
  await Promise.all(Array.from({ length: 5 }, () => context.incrementTranslationStats()));
  const persist = local.set;
  local.set = async () => { throw new Error('Offline'); };
  await assert.rejects(context.incrementTranslationStats(), /Offline/);
  local.set = persist;
  const stats = await context.incrementTranslationStats();
  assert.equal(stats.lifetime.count, 6);
  assert.equal(stats.day.count, 6);
});

test('manual translation distinguishes an empty result from a malformed response', () => {
  const { context } = fixture();
  assert.equal(context.parseBubbleArray('{"balloons":[]}', 100, 100).length, 0);
  assert.throws(() => context.parseBubbleArray('{"balloons":[{"translation":"Merhaba"}]}', 100, 100), /err_invalid_result/);
  assert.throws(() => context.parseBubbleArray('{"balloons":[]', 100, 100), /err_invalid_result/);
  const [bubble] = context.parseBubbleArray(
    '```json\n{"balloons":[{"x":0,"left":8,"top":12,"right":10,"bottom":22,"text":"Hello","translation":"Merhaba"}]}\n```',
    100, 100,
  );
  assert.equal(bubble.x, 0);
  assert.equal(bubble.width, 10);
});

test('manual translation reports the provider model that completed the request even if stats fail', async () => {
  const { context, send } = fixture();
  context.MLProviders = { style: () => '', catalog: { gemini: [['backup', 'Backup']] } };
  context.mlConfig = async () => ({ provider: 'gemini', model: 'primary' });
  context.mlEnqueue = async (config, run) => run();
  context.mlProviderCall = async (config, prompt, images, key, owner, onModel) => {
    onModel('backup');
    return '{"balloons":[{"x":0,"y":0,"width":10,"height":10,"text":"Hi","translation":"Merhaba"}]}';
  };
  context.chrome.storage.local.set = async () => { throw new Error('Storage failed'); };
  const reply = await send({ type: 'EXTRACT_BUBBLES', dataUrl, w: 100, h: 100 });
  assert.equal(reply.success, true);
  assert.equal(reply.modelLabel, 'Backup');
  assert.equal(reply.fallbackUsed, true);
  assert.equal(reply.bubbles[0].translation, 'Merhaba');
});
