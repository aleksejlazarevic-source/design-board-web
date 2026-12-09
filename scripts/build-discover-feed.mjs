import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchAllDiscoverSources } from '../lib/discover-sources.mjs';
import { validatePublicUrl } from '../lib/ssrf.mjs';

const FIELDS = ['url', 'urlKey', 'host', 'title', 'description', 'source', 'sourceUrl', 'shotUrl', 'faviconUrl'];

function canonItem(item) {
  const out = {};
  for (const key of FIELDS) out[key] = typeof item?.[key] === 'string' ? item[key] : '';
  return out;
}

function canonItems(items) {
  return (Array.isArray(items) ? items : []).map(canonItem);
}

function sameItems(next, prev) {
  return JSON.stringify(canonItems(next)) === JSON.stringify(canonItems(prev));
}

function hasValidShot(item) {
  return Boolean(item?.url && item?.shotUrl && validatePublicUrl(item.url) && validatePublicUrl(item.shotUrl));
}

function readExisting(outputPath) {
  try {
    const data = JSON.parse(readFileSync(outputPath, 'utf8'));
    if (!data || !Array.isArray(data.items)) return null;
    return {
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : '',
      items: data.items,
    };
  } catch {
    return null;
  }
}

function hold(existing, reason) {
  console.warn(`soft-HOLD: ${reason}; keeping existing feed (${existing.items.length} items)`);
  return { updated: false, held: true, count: existing.items.length };
}

export async function buildDiscoverFeed({
  outputPath,
  minItems = 10,
  fetchAllImpl = fetchAllDiscoverSources,
  nowIso,
} = {}) {
  const existing = readExisting(outputPath);
  let fresh;
  try {
    fresh = await fetchAllImpl();
  } catch (err) {
    if (existing && existing.items.length > 0) {
      return hold(existing, `scrape failed (${String(err?.message || err).slice(0, 160)})`);
    }
    throw err;
  }
  const rawItems = Array.isArray(fresh) ? fresh : fresh?.items;
  const items = canonItems(rawItems).filter(hasValidShot);
  if (items.length < minItems && existing && existing.items.length > 0) {
    return hold(existing, `fresh scrape produced ${items.length} valid entries with images (< ${minItems})`);
  }
  if (existing && sameItems(items, existing.items)) {
    return { updated: false, held: false, count: items.length };
  }
  if (!items.length) {
    return { updated: false, held: false, count: 0 };
  }
  const body = `${JSON.stringify({ updatedAt: nowIso || new Date().toISOString(), items }, null, 2)}\n`;
  const tmp = path.join(path.dirname(outputPath), `.${path.basename(outputPath)}.${process.pid}.tmp`);
  writeFileSync(tmp, body);
  renameSync(tmp, outputPath);
  return { updated: true, held: false, count: items.length };
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const outputPath = fileURLToPath(new URL('../public/discover-feed.json', import.meta.url));
  try {
    const result = await buildDiscoverFeed({ outputPath });
    console.log(JSON.stringify(result));
  } catch (err) {
    console.error(err?.stack || err?.message || err);
    process.exitCode = 1;
  }
}
