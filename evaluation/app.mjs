import * as ort from './node_modules/onnxruntime-web/dist/ort.all.bundle.min.mjs';
import { detectImage } from './lib/rtdetr.mjs';
import { detectPPOCR } from './lib/ppocr.mjs';
const $ = id => document.getElementById(id);
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
let registry, pages = [], selectedIndex, currentImage, report, session, sessionKey, controller, busy = false, drag;
let truth = { regions: [], bubbles: [] }, dirty = false;
const status = message => { $('status').textContent = message; };
function option(select, value, text) { const el = document.createElement('option'); el.value = value; el.textContent = text; select.append(el); }
function updateControls() {
  const disabled = busy || selectedIndex === undefined;
  for (const id of ['page', 'model', 'backend', 'run', 'batch', 'labelMode', 'reviewed', 'saveLabels']) $(id).disabled = disabled;
  for (const control of $('labels').querySelectorAll('button, input, select')) control.disabled = disabled;
  $('cancel').disabled = !controller;
}
async function withExclusiveOperation(operation) {
  if (busy) throw new Error('Başka bir işlem sürüyor.');
  busy = true;
  drag = null;
  updateControls();
  try { return await operation(); }
  finally { busy = false; updateControls(); }
}
function rect(b, stroke, text = '') {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  for (const [name, value] of Object.entries({ x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1], fill: 'none', stroke, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' })) el.setAttribute(name, value);
  if (text) { const title = document.createElementNS(el.namespaceURI, 'title'); title.textContent = text; el.append(title); }
  $('overlay').append(el); return el;
}
function draw() {
  $('overlay').replaceChildren();
  if (report && $('showPredictions').checked) {
    for (const b of report.bubbles) rect(b.box, '#4aa3ff', b.id);
    for (const r of report.regions) rect(r.textBox, r.needsReview ? '#ff914d' : '#d57aff', `${r.regionId}: ${r.reason ?? 'candidate'}`);
  }
  for (const b of truth.bubbles) rect(b.box, '#54e1e8', b.id);
  for (const r of truth.regions) rect(r.textBox, r.inScope === false ? '#aaa' : '#62ef86', r.id);
}
function renderLabels() {
  $('labels').replaceChildren();
  for (const item of [...truth.bubbles, ...truth.regions]) {
    const row = document.createElement('div'); row.className = 'label-row';
    const name = document.createElement('span'); name.textContent = item.id; row.append(name);
    if (item.textBox) {
      const scopeLabel = document.createElement('label'), scope = document.createElement('input'); scope.type = 'checkbox'; scope.checked = item.inScope !== false;
      scopeLabel.append(scope, ' Kapsam içi'); row.append(scopeLabel);
      scope.onchange = () => { item.inScope = scope.checked; $('reviewed').checked = false; dirty = true; draw(); };
      const select = document.createElement('select'); select.setAttribute('aria-label', `${item.id} balonu`);
      option(select, '', 'Balon dışında'); for (const b of truth.bubbles) option(select, b.id, b.id);
      select.value = item.bubbleId ?? '';
      select.onchange = () => { item.bubbleId = select.value || null; $('reviewed').checked = false; dirty = true; }; row.append(select);
    }
    const remove = document.createElement('button'); remove.textContent = 'Sil'; remove.onclick = () => {
      truth.regions = truth.regions.filter(r => r.id !== item.id); truth.bubbles = truth.bubbles.filter(b => b.id !== item.id);
      for (const r of truth.regions) if (r.bubbleId === item.id) r.bubbleId = null;
      $('reviewed').checked = false; dirty = true; renderLabels(); draw();
    }; row.append(remove); $('labels').append(row);
  }
  updateControls();
}
async function loadPage(index) {
  const next = pages[index];
  if (!next) throw new Error('Görsel bulunamadı.');
  if (dirty) await saveLabels();
  const previousElement = $('image');
  const imageElement = previousElement.cloneNode(false);
  imageElement.src = next.path;
  await imageElement.decode();
  const labels = await fetch(`/api/labels/${next.imageId}`);
  if (!labels.ok) throw new Error(`Etiketler yüklenemedi: ${labels.status}`);
  const stored = await labels.json();
  const image = await createImageBitmap(imageElement);
  if (stored && (stored.imageId !== next.imageId || stored.width !== image.width || stored.height !== image.height)) {
    image.close();
    throw new Error('Etiket görseli/boyutu uyuşmuyor');
  }
  previousElement.replaceWith(imageElement);
  currentImage?.close(); currentImage = image;
  selectedIndex = index; $('page').value = String(index); report = null;
  $('overlay').setAttribute('viewBox', `0 0 ${image.width} ${image.height}`);
  truth = stored ?? { schemaVersion: 1, imageId: next.imageId, source: next.url, width: image.width, height: image.height,
    reviewStatus: 'unreviewed', regions: [], bubbles: [] };
  dirty = false; $('reviewed').checked = truth.reviewStatus === 'human-reviewed'; renderLabels(); draw();
  status(`${next.chapter} · ${next.file} · ${image.width} × ${image.height}. Doğruluk henüz ölçülmedi.`);
}
async function getSession() {
  const model = registry.models.find(m => m.id === $('model').value), backend = $('backend').value;
  const key = `${model.sha256}:${backend}`;
  if (key !== sessionKey) {
    if (session) { await session.release(); session = null; sessionKey = null; }
    status(`${model.id} yükleniyor · ${backend}…`);
    const start = performance.now();
    session = await ort.InferenceSession.create(`/.local/models/${model.file}`, { executionProviders: [backend], graphOptimizationLevel: 'all' });
    sessionKey = key;
    window.lab.lastModelLoadMs = performance.now() - start;
    window.lab.sessionInfo = { inputNames: session.inputNames, outputNames: session.outputNames, inputMetadata: session.inputMetadata };
  }
  return { session, model, backend };
}
async function runOne() {
  const source = pages[selectedIndex];
  const { session: runner, model, backend } = await getSession();
  const detector = model.id === 'ppocrv5-mobile-det' ? detectPPOCR : detectImage;
  const result = await detector({ image: currentImage, imageId: source.imageId, session: runner, ort, model, signal: controller.signal,
    onProgress: p => status(`${source.file} · ${model.id} · dilim ${p.done}/${p.total}`) });
  controller.signal.throwIfAborted();
  result.backend = backend; result.modelLoadMs = window.lab.lastModelLoadMs; result.source = source.url;
  result.runtimeVersion = ort.env.versions; result.browser = navigator.userAgent;
  report = result; draw();
  const saved = await fetch('/api/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) });
  if (!saved.ok) throw new Error(`Rapor kaydedilemedi: ${saved.status}`);
  const unit = model.id === 'ppocrv5-mobile-det' ? 'satır bileşeni adayı (diyalog grubu değil)' : 'yazı grubu adayı';
  status(`${source.file}: ${result.regions.length} ${unit}, ${result.bubbles.length} balon; ${result.regions.filter(r => r.needsReview).length} kontrol gerekli. ${(result.timing.totalMs / 1000).toFixed(1)} sn. Recall/precision henüz ölçülmedi.`);
  return result;
}
async function run(batch = false) {
  return withExclusiveOperation(async () => {
    if (selectedIndex === undefined) throw new Error('Görsel bulunamadı.');
    controller = new AbortController();
    updateControls();
    const results = [];
    try {
      const currentChapter = pages[selectedIndex].chapter;
      const indices = batch ? pages.map((p, i) => p.chapter === currentChapter ? i : null).filter(i => i !== null) : [selectedIndex];
      for (const index of indices) {
        controller.signal.throwIfAborted();
        if (index !== selectedIndex) await loadPage(index);
        controller.signal.throwIfAborted();
        results.push(await runOne());
      }
      return results;
    } catch (error) { status(`${error.name === 'AbortError' ? 'Durduruldu' : 'Hata'}: ${error.message}`); throw error; }
    finally { controller = null; }
  });
}
const changePage = index => withExclusiveOperation(() => loadPage(index));
$('page').onchange = () => changePage(Number($('page').value)).catch(e => { $('page').value = String(selectedIndex); status(e.message); });
$('run').onclick = () => run().catch(() => {}); $('batch').onclick = () => run(true).catch(() => {});
$('cancel').onclick = () => controller?.abort(); $('showPredictions').onchange = draw;
async function saveLabels() {
  if (selectedIndex === undefined) throw new Error('Görsel bulunamadı.');
  const reviewStatus = $('reviewed').checked ? 'human-reviewed' : 'unreviewed';
  const response = await fetch('/api/labels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...truth, reviewStatus }) });
  if (!response.ok) throw new Error(`Etiket kaydı başarısız: ${await response.text()}`);
  truth.reviewStatus = reviewStatus;
  dirty = false; status(`Etiketler kaydedildi: ${truth.reviewStatus}.`);
}
$('saveLabels').onclick = () => withExclusiveOperation(saveLabels).catch(e => status(e.message));
$('reviewed').onchange = () => { dirty = true; };
window.addEventListener('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
function pointer(event) { const r = $('overlay').getBoundingClientRect(); return [
  Math.max(0, Math.min(currentImage.width, (event.clientX - r.left) / r.width * currentImage.width)),
  Math.max(0, Math.min(currentImage.height, (event.clientY - r.top) / r.height * currentImage.height))]; }
$('overlay').onpointerdown = event => {
  const mode = $('labelMode').value;
  if (!currentImage || mode === 'none' || busy || drag || event.button !== 0) return;
  drag = { start: pointer(event), pointerId: event.pointerId, mode };
  $('overlay').setPointerCapture(event.pointerId);
};
$('overlay').onpointerup = event => {
  if (drag?.pointerId !== event.pointerId) return;
  const { start, mode } = drag;
  const end = pointer(event), b = [Math.min(start[0], end[0]), Math.min(start[1], end[1]), Math.max(start[0], end[0]), Math.max(start[1], end[1])];
  drag = null; if (b[2] - b[0] < 3 || b[3] - b[1] < 3) return;
  const id = crypto.randomUUID().slice(0, 8);
  if (mode === 'bubble') truth.bubbles.push({ id: `b-${id}`, box: b });
  else truth.regions.push({ id: `t-${id}`, textBox: b, bubbleId: null, inScope: true });
  $('reviewed').checked = false; dirty = true; renderLabels(); draw();
};
$('overlay').onpointercancel = $('overlay').onlostpointercapture = event => {
  if (drag?.pointerId === event.pointerId) drag = null;
};
window.lab = { ready: false, run, loadPage: changePage, get report() { return report; }, get truth() { return truth; } };
updateControls();
try {
  const [modelsResponse, datasetResponse] = await Promise.all([fetch('/.local/models/registry.json'), fetch('/api/datasets')]);
  if (!modelsResponse.ok) throw new Error('Model yok: önce node tools/fetch-models.mjs çalıştır.');
  if (!datasetResponse.ok) throw new Error(`Veri kümeleri yüklenemedi: ${datasetResponse.status}`);
  registry = await modelsResponse.json();
  if (!registry.models.length) throw new Error('Kayıtlı model bulunamadı.');
  for (const m of registry.models) option($('model'), m.id, `${m.id} · ${(m.bytes / 1e6).toFixed(1)} MB`);
  for (const d of await datasetResponse.json()) for (const p of d.pages) {
    pages.push({ ...p, chapter: d.name, path: `/.local/${d.name}/${encodeURIComponent(p.file)}` });
    option($('page'), String(pages.length - 1), `${d.name} / ${p.file}`);
  }
  if (!pages.length) throw new Error('Görsel yok: önce npm run collect -- BÖLÜM_URL çalıştır.');
  await changePage(0); window.lab.ready = true;
} catch (error) { status(error.message); window.lab.error = error.message; }
