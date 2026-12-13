import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [manifestArg, runId, detector = 'fast', extensionArg] = process.argv.slice(2);
if (!manifestArg || !/^[a-z0-9-]+$/.test(runId || '') || !['fast', 'small', 'detailed'].includes(detector)) {
  throw new Error('Usage: node evaluation/tools/production-pages.mjs <local manifest.json> <report-id> [fast|small|detailed] [unpacked extension path]');
}
const manifestPath = resolve(manifestArg), dataDir = dirname(manifestPath);
const extensionRoot = extensionArg ? resolve(extensionArg) : resolve(root);
const executable = process.env.BRAVE_EXECUTABLE || 'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe';
const manifestBytes = await readFile(manifestPath);
const pages = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, ''));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
assert.ok(Array.isArray(pages) && pages.length && pages.length <= 250, 'Expected 1–250 local images');
for (const entry of pages) {
  assert.match(entry.file, /^[A-Za-z0-9_-]+\.(?:png|jpe?g|webp)$/i);
  assert.match(entry.imageId, /^[a-f0-9]{64}$/);
  assert.equal(sha256(await readFile(join(dataDir, entry.file))), entry.imageId, entry.file + ' hash mismatch');
}
assert.equal(new Set(pages.map(page => page.imageId)).size, pages.length, 'Duplicate image hash in manifest');

function debuggerClient(socket) {
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const reply = JSON.parse(event.data), task = pending.get(reply.id);
    if (!task) return;
    pending.delete(reply.id); clearTimeout(task.timer);
    if (reply.error) task.reject(new Error(reply.error.message));
    else task.resolve(reply.result);
  });
  socket.addEventListener('close', () => {
    for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error('Brave debugging connection closed')); }
    pending.clear();
  });
  return (method, params = {}, sessionId, limit = 15000) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, limit);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

function inBounds(box, width, height) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
    box[0] >= 0 && box[1] >= 0 && box[2] <= width && box[3] <= height && box[2] > box[0] && box[3] > box[1];
}
function overlap(a, b) {
  return Math.min(a[2], b[2]) > Math.max(a[0], b[0]) && Math.min(a[3], b[3]) > Math.max(a[1], b[1]);
}
function fractionInside(box, other) {
  const width = Math.max(0, Math.min(box[2], other[2]) - Math.max(box[0], other[0]));
  const height = Math.max(0, Math.min(box[3], other[3]) - Math.max(box[1], other[1]));
  return width * height / ((box[2] - box[0]) * (box[3] - box[1]));
}
async function measure({ source, detector }) {
  const prepared = await mlOffscreen('prepare', { source, detector });
  const { regions, ...geometry } = prepared;
  const report = { ...geometry, regions: regions.map(({ crop, ...region }) => region) };
  const translations = regions.filter(region => region.crop).map(region => ({
    regionId: region.regionId, status: 'translated',
    translatedText: 'Şöyle bir bak. Söyleyeceklerimi duydun mu?',
  }));
  const { patches, issues, timing } = await mlOffscreen('render', { source, report, translations, minFont: 12, style: 'card' });
  const warm = await mlOffscreen('prepare', { source, detector });
  return { report, patches: patches.map(({ dataUrl, ...patch }) => patch), issues, timing, warmTiming: warm.timing };
}

const server = createServer(async (request, response) => {
  const match = /^\/page\/(\d+)$/.exec(request.url);
  const entry = match && pages[Number(match[1])];
  if (!entry) { response.writeHead(404); response.end(); return; }
  try {
    const bytes = await readFile(join(dataDir, entry.file));
    const format = entry.file.split('.').at(-1).toLowerCase().replace('jpg', 'jpeg');
    response.writeHead(200, { 'Content-Type': 'image/' + format, 'Content-Length': bytes.length });
    response.end(bytes);
  } catch { response.writeHead(500); response.end(); }
});
const profileBase = join(root, 'taslak');
await mkdir(profileBase, { recursive: true });
const profile = await mkdtemp(join(profileBase, 'phase6-brave-'));
let browser, socket;
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  browser = spawn(executable, [
    '--headless=new', '--no-first-run', '--disable-sync', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=EXCLUDE 127.0.0.1, EXCLUDE localhost, MAP * ~NOTFOUND',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, '--load-extension=' + extensionRoot,
    '--disable-extensions-except=' + extensionRoot, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  let startupError;
  browser.on('error', error => { startupError = error; });
  const debugFile = join(profile, 'DevToolsActivePort');
  let port;
  for (let i = 0; i < 80 && !port; i++) {
    if (startupError) throw startupError;
    if (browser.exitCode !== null) throw new Error('Brave exited with code ' + browser.exitCode);
    port = (await readFile(debugFile, 'utf8').catch(() => '')).split(/\r?\n/)[0];
    if (!port) await wait(150);
  }
  if (!port) throw new Error('Brave did not start its local debugging endpoint');
  const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
  socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const cdp = debuggerClient(socket);
  let worker;
  for (let i = 0; i < 60 && !worker; i++) {
    worker = (await cdp('Target.getTargets')).targetInfos.find(item => item.type === 'service_worker' && item.url.endsWith('/src/background.js'));
    if (!worker) await wait(150);
  }
  assert.ok(worker, 'Extension service worker unavailable');
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId, 220000);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  let versionNumber;
  for (let i = 0; i < 60 && !versionNumber; i++) {
    versionNumber = await evaluate("typeof chrome === 'object' && chrome.runtime?.getManifest?.().version").catch(() => null);
    if (!versionNumber) await wait(150);
  }
  assert.ok(versionNumber, 'Extension API was not ready in the Brave worker');
  await evaluate("globalThis.fetch = async () => { throw new Error('Provider network disabled during evaluation'); }; true");
  const reports = [];
  for (const [index, entry] of pages.entries()) {
    const source = 'http://127.0.0.1:' + server.address().port + '/page/' + index;
    const result = await evaluate('(' + measure.toString() + ')(' + JSON.stringify({ source, detector }) + ')');
    const { report, patches, issues, timing, warmTiming } = result;
    assert.equal(report.imageId, entry.imageId, entry.file);
    assert.ok(!report.timing.cached, 'Cold run unexpectedly hit cached detection');
    assert.equal(warmTiming.cached, true, 'Warm run did not hit the detection cache');
    const invalidCardBoxes = patches.filter(patch => !inBounds(patch.box, report.width, report.height)).length;
    const overlappingCardPairs = patches.reduce((count, patch, i) => count + patches.slice(0, i).filter(other => overlap(patch.box, other.box)).length, 0);
    const panels = (entry.panels || []).map(panel => panel.bbox).filter(box => inBounds(box, report.width, report.height));
    const dialogueAreas = (entry.dialogueAreas || []).filter(box => inBounds(box, report.width, report.height));
    const placedIds = new Set(patches.map(patch => patch.regionId));
    const textWithin = (region, area) => inBounds(region.textBox, report.width, report.height) && fractionInside(region.textBox, area) >= 0.5;
    const matchedDialogueAreas = dialogueAreas.filter(area => report.regions.some(region => textWithin(region, area))).length;
    const placedDialogueAreas = dialogueAreas.filter(area => report.regions.some(region => placedIds.has(region.regionId) && textWithin(region, area))).length;
    const cardsWithinPanel = panels.length ? patches.filter(patch => panels.some(panel => fractionInside(patch.box, panel) >= 0.95)).length : null;
    reports.push({ book: entry.book, page: entry.page, file: entry.file, imageId: report.imageId, width: report.width, height: report.height,
      backend: report.backend, modelSHA256: report.modelSHA256, regions: report.regions, bubbles: report.bubbles, annotatedPanels: panels.length, cardsWithinPanel,
      dialogueAreas: dialogueAreas.length, excludedDialogueAreas: (entry.dialogueAreas?.length || 0) - dialogueAreas.length, matchedDialogueAreas, placedDialogueAreas,
      coldTiming: report.timing, warmTiming, cardTiming: timing, cards: patches.length, cardBoxes: patches, issues, invalidCardBoxes, overlappingCardPairs });
    process.stdout.write(`${index + 1}/${pages.length} ${entry.file}: ${report.regions.length} regions, ${patches.length} cards\n`);
  }
  const reportDir = join(root, 'evaluation', 'reports');
  await mkdir(reportDir, { recursive: true });
  const output = join(reportDir, runId + '.json');
  await writeFile(output, JSON.stringify({ version: versionNumber, browser: version.Browser, detector, inputSha256: sha256(manifestBytes),
    providerCalls: 0, syntheticTextForLayout: true, humanDialogueAreasUsed: reports.some(page => page.dialogueAreas > 0),
    dialogueCoverageRule: 'An annotated dialogue area counts as covered when at least half of a detected text box lies inside it. Not tight text-box precision/recall.',
    pages: reports }, null, 2) + '\n');
  console.log(output);
} finally {
  socket?.close(); browser?.kill(); server.close();
  await wait(650);
  assert.equal(dirname(profile), resolve(profileBase));
  assert.ok(basename(profile).startsWith('phase6-brave-') && isAbsolute(profile));
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
