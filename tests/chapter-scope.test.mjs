import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/page-content.js', import.meta.url), 'utf8');
const discovery = source.slice(source.indexOf('  function candidates()'), source.indexOf('  function elementFor('));

function fixture(initialY = 700, duplicate = false, reachBottom = true) {
  const imageSources = ['first', 'second', 'last', duplicate ? 'last' : 'extra'];
  const calls = [];
  let y = initialY, loaded = 2;
  const images = imageSources.map((source, i) => ({
    currentSrc: 'https://reader.test/' + source,
    closest: () => null, dataset: {}, naturalWidth: 900, naturalHeight: 700, complete: true,
    getBoundingClientRect: () => ({ top: i * 700 - y, bottom: (i + 1) * 700 - y, left: 0, right: 900, width: 900, height: 700 }),
  }));
  const context = vm.createContext({
    get scrollY() { return y; },
    scrollX: 0, innerHeight: 700, innerWidth: 900, location: { href: 'https://reader.test/chapter' },
    document: { get images() { return images.slice(0, loaded); }, documentElement: { scrollHeight: reachBottom ? 2800 : 200000 } },
    window: {
      scrollTo(options) { calls.push(options.top); y = options.top; },
      scrollBy(options) { y = Math.min(2100, y + options.top); if (y >= 850) loaded = images.length; },
    },
    alive() {}, T: key => key, setTimeout: fn => { queueMicrotask(fn); }, clearTimeout() {},
  });
  vm.runInContext(discovery, context);
  return { run: scope => context.discover(0, scope), calls };
}

const names = result => Array.from(result.pages, page => page.source.split('/').at(-1));

test('current scope selects the most visible image and performs no discovery scroll', async () => {
  const f = fixture();
  const result = await f.run('current');
  assert.deepEqual(names(result), ['second']);
  assert.deepEqual(f.calls, []);
  assert.equal(result.discovery.imageCount, 1);
});

test('remaining scope excludes earlier images and includes lazy-loaded images', async () => {
  const f = fixture();
  const result = await f.run('remaining');
  assert.deepEqual(names(result), ['second', 'last', 'extra']);
  assert.deepEqual(f.calls, [700]);
  assert.equal(result.discovery.partial, false);
});

test('whole chapter scans from the top, counts duplicate display images and restores position', async () => {
  const f = fixture(700, true);
  const result = await f.run('all');
  assert.deepEqual(names(result), ['first', 'second', 'last']);
  assert.equal(result.discovery.imageCount, 4);
  assert.deepEqual(f.calls, [0, 700]);
});

test('current scope asks the reader to center an image when two are equally visible', async () => {
  const f = fixture(350);
  await assert.rejects(f.run('current'), /panel_scope_ambiguous/);
  assert.deepEqual(f.calls, []);
});

test('a scan that cannot settle at the bottom reports a partial count and restores position', async () => {
  const f = fixture(700, false, false);
  const result = await f.run('remaining');
  assert.equal(result.discovery.partial, true);
  assert.deepEqual(names(result), ['second', 'last', 'extra']);
  assert.deepEqual(f.calls, [700]);
});
