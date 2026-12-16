import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/page-content.js', import.meta.url), 'utf8');

test('scroll indexes a long chapter once, skips unchanged writes and tracks replaced images', () => {
  let reads = 0, writes = 0;
  const layers = new Map(), images = [], listeners = {}, frames = [];
  const node = () => ({ style: { set cssText(value) { writes++; this.text = value; } } });
  const css = { transform: 'none', objectFit: 'fill', objectPosition: '50% 50%' };
  for (const side of ['Left', 'Right', 'Top', 'Bottom']) css['border'+side+'Width'] = css['padding'+side] = '0px';
  const image = (id, top) => ({
    get currentSrc() { reads++; return id; }, isConnected: true, naturalWidth: 800, naturalHeight: 900,
    getBoundingClientRect: () => ({ left: 0, top: top - context.scrollY, width: 800, height: 900 })
  });
  const context = vm.createContext({
    document: { images }, window: { addEventListener(name, fn) { listeners[name] = fn; } },
    MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    scrollX: 0, scrollY: 0, requestAnimationFrame: fn => frames.push(fn), getComputedStyle: () => css, layers
  });
  vm.runInContext(source.replace('const layers = new Map();', ''), context);
  listeners.scroll();
  assert.equal(frames.length, 0);
  for (let i = 0; i < 100; i++) {
    images.push(image(String(i), i * 900));
    layers.set(String(i), { root: node(), inner: node(), width: 800, height: 900,
      patches: new Map([['a', node()]]), markers: new Map([['a', node()]]) });
  }
  const scroll = () => { context.scrollY += 50; listeners.scroll(); listeners.scroll(); assert.equal(frames.length, 1); frames.shift()(); };
  scroll();
  assert.equal(writes, 200);
  reads = writes = 0;
  scroll();
  assert.equal(reads, 100);
  assert.equal(writes, 0);
  const first = layers.get('0');
  images[0] = image('placeholder', 0);
  scroll();
  assert.equal(first.root.hidden, true);
  images[0] = image('0', 25);
  scroll();
  assert.equal(first.root.hidden, false);
  assert.match(first.root.style.text, /top:25px/);
  assert.equal(writes, 1);
});
