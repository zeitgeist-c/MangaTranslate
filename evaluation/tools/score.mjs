import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { scorePage, summarize } from '../lib/metrics.mjs';
const modelId = process.argv[2] ?? 'rtdetr-int8';
const backend = process.argv[3] ?? 'wasm';
if (!['wasm', 'webgpu'].includes(backend)) throw new Error('Unknown backend');
if (!['rtdetr-int8', 'rtdetr-fp32', 'rtdetr-v4-small'].includes(modelId)) throw new Error('Unknown model');
const queueBytes = await readFile(resolve('dataset-review-queue.json'));
const queue = JSON.parse(queueBytes).queue;
const queued = new Map(queue.map(page => [page.imageId, page]));
if (queued.size !== queue.length) throw new Error('Frozen review queue has duplicate image IDs');
let verifiedImages = 0;
const unavailableImages = [];
for (const entry of queue) {
  if (!/^[a-f0-9]{64}$/.test(entry.imageId) || !/^chapter-\d+$/.test(entry.chapter) ||
      !/^[A-Za-z0-9_-]+\.(?:png|webp|jpe?g)$/i.test(entry.file)) throw new Error('Invalid image identity or path in frozen review queue');
  const sha = createHash('sha256');
  try {
    for await (const chunk of createReadStream(resolve('.local', entry.chapter, entry.file))) sha.update(chunk);
    if (sha.digest('hex') === entry.imageId) verifiedImages++;
    else unavailableImages.push({ imageId: entry.imageId, reason: 'image_hash_mismatch' });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    unavailableImages.push({ imageId: entry.imageId, reason: 'missing_image' });
  }
}
const pages = [], skipped = [];
const labelFiles = await readdir(resolve('.local/labels')).catch(error => {
  if (error.code === 'ENOENT') return [];
  throw error;
});
const labeled = new Set();
let humanReviewedImages = 0;
for (const file of labelFiles.sort()) {
  if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
  const label = JSON.parse(await readFile(resolve('.local/labels', file), 'utf8'));
  if (label.imageId !== file.slice(0, -5)) throw new Error('Label image ID does not match its filename');
  const entry = queued.get(label.imageId);
  if (!entry) { skipped.push({ imageId: label.imageId, reason: 'not_in_frozen_review_queue' }); continue; }
  labeled.add(label.imageId);
  if (label.reviewStatus !== 'human-reviewed') { skipped.push({ imageId: label.imageId, reason: 'unreviewed' }); continue; }
  if (label.width !== entry.width || label.height !== entry.height) throw new Error('Label dimensions do not match frozen queue');
  humanReviewedImages++;
  let prediction;
  try { prediction = JSON.parse(await readFile(resolve('reports', `${label.imageId}-${modelId}-${backend}.json`), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; skipped.push({ imageId: label.imageId, reason: 'missing_prediction' }); continue; }
  pages.push({ imageId: label.imageId, split: entry.split, sourceGroup: entry.sourceGroup,
    humanReviewedRegions: label.regions.filter(r => r.inScope !== false).length, ...scorePage(prediction, label) });
}
for (const entry of queue) {
  if (!labeled.has(entry.imageId)) skipped.push({ imageId: entry.imageId, reason: 'missing_label' });
}
const perSplit = Object.fromEntries(['development', 'acceptance', 'stress'].map(split => [split, summarize(pages.filter(p => p.split === split))]));
const groups = new Map(); let leakage = false;
for (const page of queue) { if (groups.has(page.sourceGroup) && groups.get(page.sourceGroup) !== page.split) leakage = true; groups.set(page.sourceGroup, page.split); }
const reviewedRegions = pages.reduce((sum, page) => sum + page.humanReviewedRegions, 0);
const datasetGatePassed = !leakage && verifiedImages === queue.length && pages.length === queue.length && queue.length >= 35 && reviewedRegions >= 200 &&
  perSplit.development.pages >= 10 && perSplit.acceptance.pages >= 20 && perSplit.stress.pages >= 5;
const detectionAcceptancePassed = datasetGatePassed && perSplit.acceptance.qualityTargetMet === true && perSplit.stress.qualityTargetMet === true;
const report = { modelId, backend, queueSha256: createHash('sha256').update(queueBytes).digest('hex'),
  queuedImages: queue.length, verifiedImages, unavailableImages, humanReviewedImages, summary: summarize(pages), perSplit, pages, skipped, reviewedRegions, leakage,
  datasetGatePassed, detectionAcceptancePassed, acceptancePassed: false,
  remainingProductGates: 'Human representativeness review, shape/rendering and live-reader lifecycle acceptance remain separate. Detection acceptance alone is not product acceptance.' };
await mkdir(resolve('reports'), { recursive: true });
await writeFile(resolve('reports', `score-${modelId}-${backend}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
