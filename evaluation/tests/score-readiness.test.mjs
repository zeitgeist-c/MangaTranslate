import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const score = fileURLToPath(new URL('../tools/score.mjs', import.meta.url));
const reports = fileURLToPath(new URL('../reports/', import.meta.url));

test('scoring identifies each unavailable input without treating missing data as acceptance', async () => {
  await mkdir(reports, { recursive: true });
  const directory = await mkdtemp(join(reports, 'score-fixture-'));
  try {
    const fixtures = ['absent', 'verified', 'expected'];
    const queue = fixtures.map((seed, i) => ({
      imageId: createHash('sha256').update(seed).digest('hex'), width: 40, height: 40,
      chapter: 'chapter-1', file: `${i}.webp`,
      split: ['development', 'acceptance', 'stress'][i], sourceGroup: seed,
    }));
    await writeFile(join(directory, 'dataset-review-queue.json'), JSON.stringify({ queue }));
    const labels = join(directory, '.local', 'labels');
    await mkdir(labels, { recursive: true });
    const chapter = join(directory, '.local', 'chapter-1');
    await mkdir(chapter, { recursive: true });
    await writeFile(join(chapter, queue[1].file), fixtures[1]);
    await writeFile(join(chapter, queue[2].file), 'modified');
    await writeFile(join(labels, queue[1].imageId + '.json'), JSON.stringify({ ...queue[1], reviewStatus: 'unreviewed' }));
    await writeFile(join(labels, queue[2].imageId + '.json'), JSON.stringify({ ...queue[2], reviewStatus: 'human-reviewed' }));
    const output = JSON.parse(execFileSync(process.execPath, [score], { cwd: directory, encoding: 'utf8' }));
    assert.match(output.queueSha256, /^[a-f0-9]{64}$/);
    assert.equal(output.queuedImages, 3);
    assert.equal(output.verifiedImages, 1);
    assert.deepEqual(output.unavailableImages, [
      { imageId: queue[0].imageId, reason: 'missing_image' },
      { imageId: queue[2].imageId, reason: 'image_hash_mismatch' },
    ]);
    assert.equal(output.humanReviewedImages, 1);
    assert.equal(output.summary.pages, 0);
    assert.deepEqual(Object.fromEntries(output.skipped.map(({ imageId, reason }) => [imageId, reason])), {
      [queue[0].imageId]: 'missing_label',
      [queue[1].imageId]: 'unreviewed',
      [queue[2].imageId]: 'missing_prediction',
    });
    assert.equal(output.datasetGatePassed, false);
    assert.equal(output.detectionAcceptancePassed, false);
  } finally {
    if (dirname(resolve(directory)) !== resolve(reports) || !basename(directory).startsWith('score-fixture-')) {
      throw new Error('Unexpected score fixture directory');
    }
    await rm(directory, { recursive: true, force: true });
  }
});
