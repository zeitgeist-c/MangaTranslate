import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';

async function worker(createDocument) {
  const counts = { checks: 0, creates: 0, messages: 0 };
  let ready = false;
  const context = vm.createContext({
    crypto: webcrypto, setTimeout, clearTimeout, T: key => key,
    chrome: {
      runtime: {
        getURL: path => path, onMessage: { addListener() {} },
        async getContexts() { counts.checks++; return ready ? [{}] : []; },
        async sendMessage({ key }) {
          assert.ok(ready);
          counts.messages++;
          return { ok: true, value: key };
        },
      },
      offscreen: {
        async createDocument() { counts.creates++; await createDocument(); ready = true; },
      },
    },
  });
  for (const file of ['page/queue.js', 'page-background.js']) {
    vm.runInContext(await readFile(new URL('../src/' + file, import.meta.url), 'utf8'), context);
  }
  return { counts, read: key => context.mlOffscreen('read', { key }) };
}

test('concurrent region reads share one offscreen lookup and wait until startup completes', async () => {
  let release;
  const startup = new Promise(resolve => { release = resolve; });
  const { counts, read } = await worker(() => startup);
  const keys = Array.from({ length: 20 }, (_, i) => 'region-' + i);
  const batch = Promise.all(keys.map(read));
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(await batch, keys);
  assert.deepEqual(counts, { checks: 1, creates: 1, messages: 20 });
  assert.equal(await read('next'), 'next');
  assert.deepEqual(counts, { checks: 2, creates: 1, messages: 21 });
});

test('failed offscreen startup releases all waiters and allows a later retry', async () => {
  let fail = true;
  const { counts, read } = await worker(() => { if (fail) throw new Error('startup failed'); });
  const results = await Promise.allSettled([read('a'), read('b')]);
  for (const result of results) assert.equal(result.reason.message, 'startup failed');
  fail = false;
  assert.equal(await read('c'), 'c');
  assert.deepEqual(counts, { checks: 2, creates: 2, messages: 1 });
});
