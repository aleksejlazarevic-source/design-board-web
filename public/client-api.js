// Drop-in api() adapter over the browser store. No Node built-ins.

import { analyzeImageBlob } from './analyze-pixels.js';
import { buildStarterPrompt } from './skills-logic.js';
import {
  MAX_SITES,
  buildDeterministicSkill,
  collectSkillInputs,
  downscaleBlobToJpegBase64,
  generateSkillWithGemini,
  normalizeSkillSlug,
} from './skill-gen-web.js';
import { normalizeCategory, normalizeUrl } from './store.js';
import { buildZip } from './zip.js';
import { createEnrichClient } from './enrich-client.js';

const GEMINI_STORAGE_KEY = 'design-board-gemini-key';

function storageGet(storage, key) {
  try {
    return storage && typeof storage.getItem === 'function' ? (storage.getItem(key) || '') : '';
  } catch {
    return '';
  }
}

function storageSet(storage, key, value) {
  try {
    if (storage && typeof storage.setItem === 'function') storage.setItem(key, value);
  } catch {
    /* private mode or a full quota */
  }
}

function storageRemove(storage, key) {
  try {
    if (storage && typeof storage.removeItem === 'function') storage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function createDefaultGeminiKeyStore({
  sessionStorageImpl = globalThis.sessionStorage,
  localStorageImpl = globalThis.localStorage,
} = {}) {
  return {
    get() {
      return storageGet(sessionStorageImpl, GEMINI_STORAGE_KEY) || storageGet(localStorageImpl, GEMINI_STORAGE_KEY) || '';
    },
    set(key, { persist = false } = {}) {
      const value = String(key ?? '');
      if (persist) {
        if (value) storageSet(localStorageImpl, GEMINI_STORAGE_KEY, value);
        else storageRemove(localStorageImpl, GEMINI_STORAGE_KEY);
        storageRemove(sessionStorageImpl, GEMINI_STORAGE_KEY);
      } else {
        if (value) storageSet(sessionStorageImpl, GEMINI_STORAGE_KEY, value);
        else storageRemove(sessionStorageImpl, GEMINI_STORAGE_KEY);
        storageRemove(localStorageImpl, GEMINI_STORAGE_KEY);
      }
    },
    clear() {
      storageRemove(sessionStorageImpl, GEMINI_STORAGE_KEY);
      storageRemove(localStorageImpl, GEMINI_STORAGE_KEY);
    },
    isPersisted() {
      return !!storageGet(localStorageImpl, GEMINI_STORAGE_KEY);
    },
  };
}

function defaultTriggerDownload(blob, filename) {
  const doc = globalThis.document;
  const urlApi = globalThis.URL;
  if (!doc || typeof doc.createElement !== 'function' || !urlApi?.createObjectURL) return;
  const url = urlApi.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  if (doc.body) doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try { urlApi.revokeObjectURL(url); } catch { /* already revoked */ }
  }, 1500);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function splitPath(path) {
  const text = String(path || '');
  const q = text.indexOf('?');
  let pathname = q >= 0 ? text.slice(0, q) : text;
  const search = q >= 0 ? text.slice(q + 1) : '';
  if (!pathname.startsWith('/')) pathname = '/' + pathname;
  if (pathname.startsWith('/api/')) pathname = pathname.slice(4);
  else if (pathname === '/api') pathname = '/';
  return { pathname, params: new URLSearchParams(search) };
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function slugPart(value, fallback) {
  const text = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return text || fallback;
}

function extOf(type) {
  const text = String(type || '').toLowerCase();
  if (text.includes('jpeg') || text.includes('jpg')) return 'jpg';
  if (text.includes('webp')) return 'webp';
  if (text.includes('gif')) return 'gif';
  if (text.includes('avif')) return 'avif';
  if (text.includes('svg')) return 'svg';
  if (text.includes('icon')) return 'ico';
  return 'png';
}

function dataUrlToBlob(value) {
  const match = String(value || '').match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
  if (!match) return null;
  const type = match[1] || 'application/octet-stream';
  try {
    let bytes;
    if (match[2]) {
      const bin = atob(match[3].replace(/\s/g, ''));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(match[3]));
    }
    if (!bytes.length || bytes.length > 10_000_000) return null;
    return new Blob([bytes], { type });
  } catch {
    return null;
  }
}

async function blobBytes(blob) {
  if (!blob) return null;
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return null;
}

function linkedId(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function stampDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function fontLine(fonts) {
  const list = asList(fonts);
  if (!list.length) return '–';
  return list.map((font) => {
    if (typeof font === 'string') return font;
    return `${font?.role || 'font'}: ${font?.family || ''}`.trim();
  }).join('; ');
}

function hexes(palette) {
  return asList(palette).map((entry) => (typeof entry === 'string' ? entry : entry?.hex)).filter(Boolean);
}

export function createClientApi({
  store,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  geminiKeyStore = createDefaultGeminiKeyStore(),
  discoverFeedUrl = '/discover-feed.json',
  triggerDownload = defaultTriggerDownload,
  analyzeBlobImpl = analyzeImageBlob,
  downscaleBlobImpl = downscaleBlobToJpegBase64,
} = {}) {
  if (!store) throw new Error('store is required');
  const enricher = createEnrichClient({ store, fetchImpl, analyzeBlobImpl });
  let feedSeeded = false;
  let finderStatus = { running: false };
  let qposNext = 1;

  async function hydrateItem(item) {
    if (!item) return null;
    const shot = item.shotBlobKey
      ? ((await store.getBlobUrl(item.shotBlobKey)) || '')
      : (item.previewShotUrl ? '/api/image?url=' + encodeURIComponent(item.previewShotUrl) + '&kind=shot' : '');
    const favicon = item.faviconBlobKey
      ? ((await store.getBlobUrl(item.faviconBlobKey)) || '')
      : (item.previewFaviconUrl ? '/api/image?url=' + encodeURIComponent(item.previewFaviconUrl) + '&kind=icon' : '');
    return {
      ...item,
      title: item.title || item.siteName || item.host || '',
      description: item.description || '',
      siteName: item.siteName || '',
      note: item.note || '',
      favourite: !!item.favourite,
      palette: asList(item.palette),
      families: asList(item.families),
      fonts: asList(item.fonts),
      tags: asList(item.tags),
      error: item.error || '',
      theme: item.theme || '',
      shot,
      favicon,
    };
  }

  async function hydrateSnip(snip) {
    if (!snip) return null;
    const image = snip.imageBlobKey ? ((await store.getBlobUrl(snip.imageBlobKey)) || '') : '';
    const nobg = snip.nobgBlobKey ? ((await store.getBlobUrl(snip.nobgBlobKey)) || '') : '';
    return {
      ...snip,
      image,
      nobg,
      svg: snip.svg || '',
      showNobg: !!snip.showNobg,
      palette: asList(snip.palette),
      note: snip.note || '',
      sourceUrl: snip.sourceUrl || '',
      sourceTitle: snip.sourceTitle || '',
      sourceHost: snip.sourceHost || '',
    };
  }

  async function buildCounts() {
    const counts = await store.counts();
    return { ...counts, working: enricher.isWorking(), finder: { ...finderStatus } };
  }

  async function savedItemsNewestFirst() {
    const items = await store.getAllItems();
    return items
      .filter((item) => item && item.state === 'saved')
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0) || (b.id - a.id));
  }

  async function groupSnips(rows) {
    const hydrated = [];
    for (const row of rows) hydrated.push(await hydrateSnip(row));
    const byKey = new Map();
    for (const snip of hydrated) {
      if (!snip) continue;
      const key = snip.categoryKey || '';
      let group = byKey.get(key);
      if (!group) {
        group = { key, display: snip.category || key, snips: [] };
        byKey.set(key, group);
      }
      group.snips.push(snip);
    }
    const groups = [...byKey.values()];
    for (const group of groups) {
      group.snips.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.id - a.id));
      group.display = group.snips[0]?.category || group.display;
    }
    groups.sort((a, b) => b.snips.length - a.snips.length || a.display.localeCompare(b.display) || a.key.localeCompare(b.key));
    const categories = groups.map((group) => ({ key: group.key, display: group.display, count: group.snips.length }));
    return { snips: groups.flatMap((group) => group.snips), groups, categories };
  }

  async function readFeed(url, headers) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
    const res = await fetchImpl(url, headers ? { headers } : undefined);
    if (!res || !res.ok) throw new Error('feed HTTP ' + (res && res.status ? res.status : 0));
    const data = await res.json();
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  async function seenKeys() {
    const seen = new Set();
    const items = await store.getAllItems();
    let maxPos = 0;
    for (const item of items) {
      if (!item) continue;
      if (item.urlKey) seen.add(item.urlKey);
      const norm = normalizeUrl(item.url || '');
      if (norm?.key) seen.add(norm.key);
      if ((item.qpos || 0) > maxPos) maxPos = item.qpos;
    }
    if (maxPos + 1 > qposNext) qposNext = maxPos + 1;
    return seen;
  }

  async function upsertDiscoverEntries(entries) {
    const seen = await seenKeys();
    let added = 0;
    for (const entry of entries || []) {
      if (!entry || typeof entry !== 'object') continue;
      const norm = normalizeUrl(entry.url || '');
      const urlKey = entry.urlKey || norm?.key || '';
      if (!urlKey) continue;
      if (seen.has(urlKey) || (norm?.key && seen.has(norm.key))) continue;
      seen.add(urlKey);
      if (norm?.key) seen.add(norm.key);
      const shotUrl = entry.shotUrl || '';
      const qpos = qposNext;
      qposNext += 1;
      await store.addItem({
        url: norm?.url || entry.url || '',
        urlKey: norm?.key || urlKey,
        host: norm?.host || entry.host || '',
        title: entry.title || norm?.host || entry.host || '',
        description: entry.description || '',
        siteName: entry.siteName || '',
        source: entry.source || '',
        sourceUrl: entry.sourceUrl || '',
        state: 'queued',
        enrich: shotUrl ? 'done' : 'partial',
        previewShotUrl: shotUrl,
        previewFaviconUrl: entry.faviconUrl || '',
        palette: [],
        families: [],
        fonts: [],
        tags: [],
        note: '',
        favourite: false,
        error: '',
        theme: '',
        qpos,
        createdAt: Date.now(),
        savedAt: null,
        updatedAt: Date.now(),
      });
      added += 1;
    }
    return added;
  }

  async function queuedSlice(limit) {
    const items = await store.getAllItems();
    const queued = items
      .filter((item) => item && item.state === 'queued')
      .sort((a, b) => (a.qpos || 0) - (b.qpos || 0) || (a.id - b.id));
    const slice = [];
    for (const item of queued.slice(0, limit)) slice.push(await hydrateItem(item));
    return slice;
  }

  function blankItem(norm) {
    const now = Date.now();
    return {
      url: norm.url,
      urlKey: norm.key,
      host: norm.host,
      title: norm.host,
      description: '',
      siteName: '',
      state: 'saved',
      enrich: 'pending',
      source: 'pasted',
      favourite: false,
      note: '',
      tags: [],
      palette: [],
      families: [],
      fonts: [],
      theme: '',
      error: '',
      createdAt: now,
      savedAt: now,
      updatedAt: now,
    };
  }

  function internalApiUrl(raw) {
    const origin = globalThis.location?.origin;
    if (!origin) return false;
    try {
      const url = new URL(String(raw), origin);
      return url.origin === origin && url.pathname.startsWith('/api/');
    } catch {
      return false;
    }
  }

  async function addUrls(urls) {
    const list = asList(urls).slice(0, 50);
    const results = [];
    for (const raw of list) {
      if (internalApiUrl(raw)) {
        results.push({ url: raw, error: 'Cannot save internal API URL' });
        continue;
      }
      const norm = normalizeUrl(raw);
      if (!norm) {
        results.push({ input: raw, error: 'not a valid link' });
        continue;
      }
      const existing = await store.getItemByUrlKey(norm.key);
      if (existing && existing.state === 'saved') {
        results.push({ input: raw, duplicate: true, item: await hydrateItem(existing) });
        continue;
      }
      if (existing && (existing.state === 'queued' || existing.state === 'discarded' || existing.state === 'removed')) {
        const patch = {
          state: 'saved',
          url: norm.url,
          host: norm.host,
          savedAt: Date.now(),
          updatedAt: Date.now(),
        };
        let follow = 'none';
        if (existing.shotBlobKey) follow = 'keep';
        else if (existing.previewShotUrl) follow = 'preview';
        else if (existing.enrich !== 'done') {
          patch.enrich = 'pending';
          patch.error = '';
          follow = 'enrich';
        }
        const item = await store.updateItem(existing.id, patch);
        if (follow === 'preview') enricher.enqueuePreviewCache(item.id);
        else if (follow === 'enrich') enricher.enqueue(item.id);
        results.push({ input: raw, revived: true, item: await hydrateItem(item) });
        continue;
      }
      const item = await store.addItem(blankItem(norm));
      enricher.enqueue(item.id);
      results.push({ input: raw, added: true, item: await hydrateItem(item) });
    }
    return results;
  }

  async function requireItem(id) {
    const item = await store.getItem(id);
    if (!item) throw httpError(404, 'no such item');
    return item;
  }

  async function deleteBlobIf(key) {
    if (key) {
      try { await store.deleteBlob(key); } catch { /* already gone */ }
    }
  }

  function cleanTags(tags) {
    return [...new Set(asList(tags).map((tag) => String(tag).trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 20);
  }

  async function buildExport() {
    const saved = await savedItemsNewestFirst();
    const snipRows = await store.getAllSnips();
    const { groups } = await groupSnips(snipRows);
    const entries = [];
    const sites = [];
    for (const item of saved) {
      let screenshot = '';
      if (item.shotBlobKey) {
        const blob = await store.getBlob(item.shotBlobKey);
        const bytes = await blobBytes(blob);
        if (bytes) {
          screenshot = `shots/${item.id}-${slugPart(item.host, 'site')}.${extOf(blob.type)}`;
          entries.push({ name: screenshot, data: bytes });
        }
      }
      sites.push({
        url: item.url,
        title: item.title || item.host || '',
        description: item.description || '',
        favourite: !!item.favourite,
        notes: item.note || '',
        tags: asList(item.tags),
        theme: item.theme || '',
        palette: hexes(item.palette),
        colourFamilies: asList(item.families),
        fonts: asList(item.fonts),
        screenshot,
        savedAt: item.savedAt ? new Date(item.savedAt).toISOString() : '',
        foundOn: item.source || '',
      });
    }
    const snipExports = [];
    for (const group of groups) {
      for (const snip of group.snips) {
        const cat = slugPart(snip.categoryKey, 'snip');
        let image = '';
        let nobg = '';
        const imageBlob = snip.imageBlobKey ? await store.getBlob(snip.imageBlobKey) : null;
        const imageBytes = await blobBytes(imageBlob);
        if (imageBytes) {
          image = `snips/${snip.id}-${cat}.png`;
          entries.push({ name: image, data: imageBytes });
        }
        const nobgBlob = snip.nobgBlobKey ? await store.getBlob(snip.nobgBlobKey) : null;
        const nobgBytes = await blobBytes(nobgBlob);
        if (nobgBytes) {
          nobg = `snips/${snip.id}-${cat}-nobg.png`;
          entries.push({ name: nobg, data: nobgBytes });
        }
        if (snip.svg) {
          entries.push({ name: `snips/${snip.id}-${cat}.svg`, data: snip.svg });
        }
        const chosen = (snip.showNobg && nobg) ? nobg : image;
        snipExports.push({
          category: snip.category,
          categoryKey: snip.categoryKey,
          image,
          nobg,
          showNobg: !!snip.showNobg,
          chosen,
          palette: hexes(snip.palette),
          sourceUrl: snip.sourceUrl || '',
          sourceTitle: snip.sourceTitle || '',
          sourceHost: snip.sourceHost || '',
          createdAt: snip.createdAt ? new Date(snip.createdAt).toISOString() : '',
          group,
        });
      }
    }
    const exportedAt = new Date();
    const payload = { exportedAt: exportedAt.toISOString(), sites, snips: snipExports.map(({ group, ...row }) => row) };
    let md = `# Design Board export\n\n${sites.length} saved sites · ${snipExports.length} snips · exported ${exportedAt.toISOString().slice(0, 16).replace('T', ' ')}\n\n`;
    md += '> Use this collection as raw material for a web-design skill: look for what the favourites (★) and snips have in common — type pairings, palettes, logos, spacing, layout patterns — and write those down as rules.\n\n';
    md += '## Sites\n\n';
    for (const site of sites) {
      md += `### ${site.favourite ? '★ ' : ''}${site.title || site.url}\n\n- URL: ${site.url}\n`;
      if (site.description) md += `- About: ${site.description}\n`;
      md += `- Theme: ${site.theme || 'unknown'}\n- Palette: ${site.palette.length ? site.palette.join(', ') : '–'}\n`;
      md += `- Fonts: ${fontLine(site.fonts)}\n`;
      md += `- Tags: ${site.tags.length ? site.tags.join(', ') : '–'}\n`;
      if (site.notes) md += `- Notes: ${String(site.notes).replace(/\n/g, ' ')}\n`;
      if (site.screenshot) md += `- Screenshot: ${site.screenshot}\n`;
      md += `- Saved: ${site.savedAt}\n\n`;
    }
    md += '## Snips\n\n';
    if (!groups.length) md += '_No snips yet._\n\n';
    for (const group of groups) {
      md += `### ${group.display}\n\n`;
      for (const snip of snipExports.filter((row) => row.group === group)) {
        md += `- From [${snip.sourceTitle || snip.sourceHost || snip.sourceUrl}](${snip.sourceUrl})\n`;
        if (snip.chosen) md += `  - Image: ${snip.chosen}\n`;
        if (snip.image && snip.image !== snip.chosen) md += `  - Original: ${snip.image}\n`;
        if (snip.nobg && snip.nobg !== snip.chosen) md += `  - Without background: ${snip.nobg}\n`;
        if (snip.palette.length) md += `  - Palette: ${snip.palette.join(', ')}\n`;
        md += `  - Saved: ${snip.createdAt}\n\n`;
      }
    }
    const json = JSON.stringify(payload, null, 2);
    entries.unshift({ name: 'design-board.json', data: json }, { name: 'design-board.md', data: md });
    return { entries, count: sites.length, snips: snipExports.length };
  }

  async function loadSkillItems(itemIds) {
    if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > MAX_SITES) {
      throw httpError(400, 'itemIds must be 1 to 20 unique positive integer ids of saved items');
    }
    const seen = new Set();
    const saved = await store.getAllItems();
    const items = [];
    for (const raw of itemIds) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id <= 0 || seen.has(id)) {
        throw httpError(400, 'itemIds must be 1 to 20 unique positive integer ids of saved items');
      }
      seen.add(id);
      const item = saved.find((row) => row.id === id && row.state === 'saved');
      if (!item) throw httpError(400, 'itemIds must all be existing saved items');
      items.push(item);
    }
    return items;
  }

  async function api(path, method = 'GET', body, opts = {}) {
    const { pathname, params } = splitPath(path);
    const m = String(method || 'GET').toUpperCase();
    const payload = body && typeof body === 'object' ? body : {};
    const options = opts && typeof opts === 'object' ? opts : {};

    if (m === 'GET' && pathname === '/items') {
      const items = [];
      for (const item of await savedItemsNewestFirst()) items.push(await hydrateItem(item));
      return { items, counts: await buildCounts() };
    }

    if (m === 'POST' && pathname === '/add') {
      const results = await addUrls(payload.urls);
      return { results, counts: await buildCounts() };
    }

    if (m === 'GET' && pathname === '/status') return buildCounts();

    if (m === 'GET' && pathname === '/queue') {
      const queued = (await store.counts()).queued || 0;
      if (queued === 0 && !feedSeeded) {
        feedSeeded = true;
        try {
          await upsertDiscoverEntries(await readFeed(discoverFeedUrl));
        } catch {
          /* an empty deck must not poll the static feed again */
        }
      }
      let limit = Number(params.get('limit'));
      if (!Number.isFinite(limit) || limit <= 0) limit = 6;
      limit = Math.min(Math.floor(limit), 20);
      return { items: await queuedSlice(limit), counts: await buildCounts() };
    }

    if (m === 'POST' && pathname === '/finder/run') {
      finderStatus = { running: true, startedAt: Date.now() };
      let entries = [];
      try {
        entries = await readFeed('/api/discover?refresh=1', { 'x-board': '1' });
      } catch {
        try { entries = await readFeed(discoverFeedUrl); }
        catch { entries = []; }
      }
      const added = await upsertDiscoverEntries(entries);
      finderStatus = { running: false, finishedAt: Date.now(), added, startedAt: finderStatus.startedAt };
      return { ok: true, added, counts: await buildCounts() };
    }

    if (m === 'POST' && pathname === '/export') {
      const built = await buildExport();
      const filename = `design-board-${stampDate()}.zip`;
      const bytes = buildZip(built.entries);
      const zipBlob = new Blob([bytes], { type: 'application/zip' });
      await triggerDownload(zipBlob, filename);
      return { ok: true, filename, count: built.count, snips: built.snips };
    }

    const itemRoute = pathname.match(/^\/items\/(\d+)(?:\/(state|retry))?$/);
    if (itemRoute) {
      const id = Number(itemRoute[1]);
      const action = itemRoute[2] || '';
      const current = await requireItem(id);
      if (m === 'PATCH' && !action) {
        const patch = { updatedAt: Date.now() };
        if ('note' in payload) patch.note = String(payload.note).slice(0, 5000);
        if ('tags' in payload) patch.tags = cleanTags(payload.tags);
        if ('favourite' in payload) patch.favourite = !!payload.favourite;
        const item = await store.updateItem(id, patch);
        return { item: await hydrateItem(item) };
      }
      if (m === 'POST' && action === 'state') {
        const state = payload.state;
        if (!['saved', 'discarded', 'queued'].includes(state)) throw httpError(400, 'bad state');
        const patch = { state, updatedAt: Date.now() };
        if (typeof payload.favourite === 'boolean') patch.favourite = payload.favourite;
        let follow = 'none';
        if (state === 'saved') {
          patch.savedAt = Date.now();
          if (current.state === 'queued') {
            if (current.shotBlobKey) follow = 'keep';
            else if (current.previewShotUrl) follow = 'preview';
            else {
              patch.enrich = 'pending';
              patch.error = '';
              follow = 'enrich';
            }
          }
        } else if (state === 'queued') {
          patch.savedAt = null;
          if (typeof payload.favourite !== 'boolean') patch.favourite = false;
        } else if (state === 'discarded' && typeof payload.favourite !== 'boolean') {
          patch.favourite = false;
        }
        const item = await store.updateItem(id, patch);
        if (follow === 'preview') enricher.enqueuePreviewCache(id);
        else if (follow === 'enrich') enricher.enqueue(id);
        return { item: await hydrateItem(item), counts: await buildCounts() };
      }
      if (m === 'POST' && action === 'retry') {
        await store.updateItem(id, { enrich: 'pending', error: '', updatedAt: Date.now() });
        enricher.enqueue(id);
        return { ok: true };
      }
      if (m === 'DELETE' && !action) {
        await deleteBlobIf(current.shotBlobKey);
        await deleteBlobIf(current.faviconBlobKey);
        await store.deleteItem(id);
        return { ok: true };
      }
    }

    if (m === 'GET' && pathname === '/snips') {
      const listed = await groupSnips(await store.getAllSnips());
      return { ...listed, counts: await buildCounts() };
    }

    if (m === 'POST' && pathname === '/snips') {
      const cat = normalizeCategory(payload.category);
      if (!cat) throw httpError(400, 'give it a name, like logo');
      const blob = dataUrlToBlob(payload.image);
      if (!blob) throw httpError(400, 'missing image');
      const src = payload.sourceUrl
        ? (normalizeUrl(payload.sourceUrl) || { url: String(payload.sourceUrl).slice(0, 500), host: '' })
        : { url: '', host: '' };
      const created = await store.addSnip({
        categoryKey: cat.key,
        category: cat.display,
        palette: asList(payload.palette).slice(0, 12),
        sourceUrl: src.url,
        sourceTitle: String(payload.sourceTitle || '').slice(0, 200),
        sourceHost: src.host || String(payload.sourceHost || '').slice(0, 80),
        itemId: linkedId(payload.itemId),
        note: payload.note ? String(payload.note).slice(0, 5000) : '',
        showNobg: false,
        svg: typeof payload.svg === 'string' && payload.svg.includes('<svg') && payload.svg.length < 800_000 ? payload.svg : '',
        createdAt: Date.now(),
      });
      const key = 'snip:' + created.id;
      await store.putBlob(key, blob);
      const snip = await store.updateSnip(created.id, { imageBlobKey: key });
      return { snip: await hydrateSnip(snip), counts: await buildCounts() };
    }

    if (m === 'POST' && pathname === '/snips/rename-category') {
      try {
        await store.renameSnipCategory(payload.fromKey, payload.display);
      } catch (err) {
        if (err?.status) throw err;
        throw httpError(400, err?.message || 'bad category');
      }
      return { ok: true };
    }

    const nobgRoute = pathname.match(/^\/snips\/(\d+)\/nobg$/);
    if (nobgRoute && m === 'POST') {
      const id = Number(nobgRoute[1]);
      const current = await store.getSnip(id);
      if (!current) throw httpError(404, 'no such snip');
      const blob = dataUrlToBlob(payload.image);
      if (!blob) throw httpError(400, 'missing image');
      const key = 'snip-nobg:' + id;
      await store.putBlob(key, blob);
      const snip = await store.updateSnip(id, { nobgBlobKey: key, nobgMethod: payload.method || 'upload' });
      return { snip: await hydrateSnip(snip) };
    }

    const snipRoute = pathname.match(/^\/snips\/(\d+)$/);
    if (snipRoute) {
      const id = Number(snipRoute[1]);
      const current = await store.getSnip(id);
      if (!current) throw httpError(404, 'no such snip');
      if (m === 'PATCH') {
        const patch = {};
        if ('category' in payload) {
          const cat = normalizeCategory(payload.category);
          if (!cat) throw httpError(400, 'bad category');
          patch.categoryKey = cat.key;
          patch.category = cat.display;
        }
        if ('showNobg' in payload) patch.showNobg = !!payload.showNobg;
        if ('note' in payload) patch.note = String(payload.note).slice(0, 5000);
        const snip = await store.updateSnip(id, patch);
        return { snip: await hydrateSnip(snip) };
      }
      if (m === 'DELETE') {
        await deleteBlobIf(current.imageBlobKey);
        await deleteBlobIf(current.nobgBlobKey);
        await store.deleteSnip(id);
        return { ok: true };
      }
    }

    if (m === 'POST' && pathname === '/skills/generate') {
      if (options.signal?.aborted) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      const items = await loadSkillItems(payload.itemIds);
      const snips = await store.getAllSnips();
      const inputs = collectSkillInputs({
        items,
        snips,
        includeSnips: payload.includeSnips !== false,
      });
      const existing = await store.getAllSkills();
      const existingSlugs = existing.map((skill) => skill.slug).filter(Boolean);
      const requestedName = typeof payload.name === 'string' ? payload.name : '';
      let result;
      if (payload.mode === 'gemini') {
        result = await generateSkillWithGemini({
          inputs,
          displayName: requestedName,
          existingSlugs,
          apiKey: geminiKeyStore.get(),
          resolveBlobBase64: async (blobKey, imageOpts) => {
            const blob = await store.getBlob(blobKey);
            if (!blob) throw new Error('missing blob');
            return downscaleBlobImpl(blob, imageOpts || {});
          },
          fetchImpl,
          signal: options.signal,
          onStage: options.onStage,
        });
      } else {
        options.onStage?.('drafting');
        const slug = normalizeSkillSlug(requestedName, existingSlugs);
        result = buildDeterministicSkill({
          slug,
          displayName: requestedName || slug,
          inputs,
        });
      }
      const skill = await store.putSkill({
        slug: result.slug,
        displayName: result.displayName,
        skillMd: result.skillMd,
        sourcesMd: result.sourcesMd,
        manifest: result.manifest,
        assetRefs: result.assetRefs || [],
        coverage: result.coverage,
        synthesisMode: result.synthesisMode,
        starterPrompt: buildStarterPrompt(result.slug),
        createdAt: Date.now(),
      });
      return {
        skill,
        slug: skill.slug,
        displayName: skill.displayName,
        skillMd: skill.skillMd,
        sourcesMd: skill.sourcesMd,
        manifest: skill.manifest,
        coverage: skill.coverage,
        synthesisMode: skill.synthesisMode,
        starterPrompt: skill.starterPrompt,
      };
    }

    if (m === 'GET' && pathname === '/skills') {
      const skills = (await store.getAllSkills())
        .slice()
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(a.slug).localeCompare(String(b.slug)));
      return { skills };
    }

    const skillRoute = pathname.match(/^\/skills\/([^/]+)$/);
    if (skillRoute && (m === 'GET' || m === 'DELETE')) {
      let slug;
      try { slug = decodeURIComponent(skillRoute[1]); }
      catch { throw httpError(400, 'invalid slug'); }
      if (!slug || slug === 'generate') throw httpError(404, 'no such skill');
      if (m === 'GET') {
        const skill = await store.getSkill(slug);
        if (!skill) throw httpError(404, 'no such skill');
        if (!skill.starterPrompt) skill.starterPrompt = buildStarterPrompt(slug);
        return { skill };
      }
      const existing = await store.getSkill(slug);
      if (!existing) throw httpError(404, 'no such skill');
      await store.deleteSkill(slug);
      return { ok: true };
    }

    throw httpError(404, 'not found');
  }

  async function downloadSnip(snip, kind = 'original') {
    if (!snip) throw httpError(404, 'no such snip');
    const useNobg = kind === 'nobg' && !!snip.nobgBlobKey;
    const key = useNobg ? snip.nobgBlobKey : snip.imageBlobKey;
    if (!key) throw httpError(404, useNobg ? 'no transparent version yet' : 'no image');
    const blob = await store.getBlob(key);
    if (!blob) throw httpError(404, 'no image');
    const host = slugPart(snip.sourceHost || 'snip', 'snip');
    const cat = slugPart(snip.categoryKey || 'snip', 'snip');
    const filename = useNobg ? `${host}-${cat}-nobg.png` : `${host}-${cat}.png`;
    await triggerDownload(blob, filename);
    return { ok: true, filename };
  }

  async function downloadSkillZip(slug) {
    const skill = await store.getSkill(slug);
    if (!skill) throw httpError(404, 'no such skill');
    const entries = [
      { name: `${slug}/SKILL.md`, data: skill.skillMd || '' },
      { name: `${slug}/sources.md`, data: skill.sourcesMd || '' },
      { name: `${slug}/manifest.json`, data: JSON.stringify(skill.manifest || {}, null, 2) },
    ];
    for (const ref of skill.assetRefs || []) {
      const rel = ref?.path || ref?.relPath || ref?.name || '';
      if (!rel || !ref.blobKey) continue;
      const blob = await store.getBlob(ref.blobKey);
      const bytes = await blobBytes(blob);
      if (!bytes) continue;
      entries.push({ name: `${slug}/${rel}`, data: bytes });
    }
    const bytes = buildZip(entries);
    const filename = `${slug}.zip`;
    await triggerDownload(new Blob([bytes], { type: 'application/zip' }), filename);
    return { ok: true, filename };
  }

  return {
    api,
    downloadSnip,
    downloadSkillZip,
    geminiKeyStore,
    getEnricher() { return enricher; },
  };
}
