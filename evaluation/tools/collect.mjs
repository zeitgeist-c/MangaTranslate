import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.local');
const missingFile = error => { if (error.code !== 'ENOENT') throw error; return null; };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function downloadImage(url, index) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('image/') || !response.body) {
    throw new Error(`Image ${index}: HTTP ${response.status}`);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 50_000_000) throw new Error('Image too large');
    chunks.push(chunk);
  }
  if (!length) throw new Error(`Image ${index}: empty response`);
  return Buffer.concat(chunks, length);
}

export async function collectChapter(chapter, directory = root) {
  if (!chapter || new URL(chapter).origin !== 'https://asurascans.com') throw new Error('Pass a public https://asurascans.com chapter URL');
  const chapterUrl = new URL(chapter);
  const slug = chapterUrl.pathname.split('/').filter(Boolean).at(-1);
  if (!/^\d+$/.test(slug)) throw new Error('Numeric chapter URL required');
  const out = resolve(directory, `chapter-${slug}`);
  const manifestPath = resolve(out, 'manifest.json');
  await mkdir(out, { recursive: true });
  const previous = await readFile(manifestPath, 'utf8').then(JSON.parse).catch(missingFile);
  if (previous && previous.source !== chapter) throw new Error('Chapter directory belongs to another source; use a separate dataset directory.');
  const response = await fetch(chapter, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Chapter HTTP ${response.status}`);
  const html = (await response.text()).replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  const urls = [...new Set(html.match(/https:\/\/cdn\.asurascans\.com\/asura-images\/chapters\/[^"\s<>\\]+\.(?:webp|png|jpe?g)(?:\?[^"\s<>\\]*)?/g) ?? [])];
  if (!urls.length) throw new Error('No chapter images; site markup may have changed');

  const sourceGroup = chapterUrl.pathname.split('/chapter/')[0];
  const pages = [];
  for (const [index, url] of urls.entries()) {
    const extension = new URL(url).pathname.split('.').at(-1);
    const file = `${String(index + 1).padStart(3, '0')}.${extension}`;
    const path = resolve(out, file);
    const existing = await readFile(path).catch(missingFile);
    const known = previous?.pages.find(page => page.file === file);
    let bytes = existing;
    if (known) {
      bytes ??= await downloadImage(url, index + 1);
      if (known.url !== url || known.imageId !== digest(bytes)) throw new Error(`Existing image cannot be verified against its source: ${file}`);
    } else {
      bytes = await downloadImage(url, index + 1);
      // An interrupted collection may have written complete images before publishing its manifest.
      if (existing && !existing.equals(bytes)) throw new Error(`Existing image cannot be verified against its source: ${file}`);
    }
    if (!existing) await writeFile(path, bytes, { flag: 'wx' });
    pages.push({ file, url, imageId: digest(bytes), bytes: bytes.length, sourceGroup, split: 'development', reviewStatus: 'unreviewed' });
  }
  const manifest = { schemaVersion: 1, collectedAt: new Date().toISOString(), source: chapter,
    note: 'Private local evaluation only; original art is not included in extension packages. No human-reviewed labels yet.', pages };
  const temporary = `${manifestPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2), { flag: 'wx' });
    await rename(temporary, manifestPath);
  } finally {
    await rm(temporary, { force: true });
  }
  return { chapter, images: pages.length, bytes: pages.reduce((n, p) => n + p.bytes, 0), out };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await collectChapter(process.argv[2])));
}
