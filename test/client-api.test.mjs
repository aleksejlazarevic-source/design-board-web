import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClientApi, createDefaultGeminiKeyStore } from '../public/client-api.js';
import { createEnrichClient } from '../public/enrich-client.js';
import { normalizeCategory } from '../public/store.js';

const SECRET = 'GEMINI-TEST-KEY-9f3a';
const PNG_BYTES = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
), (c) => c.charCodeAt(0));
const ANALYSIS = {
  theme: 'dark',
  palette: [{ hex: '#112233', share: 0.8, family: 'blue', accent: true }],
  families: ['blue'],
};

function pngBlob() {
  return new Blob([PNG_BYTES], { type: 'image/png' });
}

function pngDataUrl() {
  let bin = '';
  for (const byte of PNG_BYTES) bin += String.fromCharCode(byte);
  return 'data:image/png;base64,' + btoa(bin);
}

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(String(key), String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function pngResponse() {
  const blob = pngBlob();
  return {
    ok: true,
    status: 200,
    blob: async () => blob,
    arrayBuffer: async () => PNG_BYTES.buffer.slice(0),
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'image/png' : null) },
    json: async () => { throw new Error('not json'); },
  };
}

function copy(value) {
  return value ? { ...value } : value;
}

function createMemoryStore() {
  let nextItem = 1;
  let nextSnip = 1;
  const items = new Map();
  const urlKeys = new Map();
  const snips = new Map();
  const skills = new Map();
  const blobs = new Map();
  const urls = new Map();
  const meta = new Map();

  function rememberItem(row) {
    items.set(row.id, row);
    if (row.urlKey) urlKeys.set(row.urlKey, row.id);
  }

  return {
    async getAllItems() { return [...items.values()].map(copy); },
    async getItemsByState(state) { return [...items.values()].filter((row) => row.state === state).map(copy); },
    async getItem(id) { return copy(items.get(id)) || null; },
    async getItemByUrlKey(urlKey) {
      const id = urlKeys.get(urlKey);
      return id == null ? null : (copy(items.get(id)) || null);
    },
    async addItem(item) {
      const row = { ...item };
      delete row.id;
      if (row.urlKey && urlKeys.has(row.urlKey)) {
        const err = new Error('urlKey already exists');
        err.name = 'ConstraintError';
        throw err;
      }
      row.id = nextItem;
      nextItem += 1;
      rememberItem(row);
      return copy(row);
    },
    async putItem(item) {
      const row = { ...item };
      if (row.id == null) {
        row.id = nextItem;
        nextItem += 1;
      }
      const prev = items.get(row.id);
      if (prev?.urlKey && prev.urlKey !== row.urlKey) urlKeys.delete(prev.urlKey);
      rememberItem(row);
      return copy(row);
    },
    async updateItem(id, patch) {
      const cur = items.get(id);
      if (!cur) return null;
      const next = { ...cur, ...patch, id: cur.id };
      if (cur.urlKey && cur.urlKey !== next.urlKey) urlKeys.delete(cur.urlKey);
      rememberItem(next);
      return copy(next);
    },
    async deleteItem(id) {
      const cur = items.get(id);
      if (cur?.urlKey) urlKeys.delete(cur.urlKey);
      items.delete(id);
      return true;
    },
    async getAllSnips() { return [...snips.values()].map(copy); },
    async getSnip(id) { return copy(snips.get(id)) || null; },
    async addSnip(snip) {
      const row = { ...snip };
      delete row.id;
      row.id = nextSnip;
      nextSnip += 1;
      snips.set(row.id, row);
      return copy(row);
    },
    async updateSnip(id, patch) {
      const cur = snips.get(id);
      if (!cur) return null;
      const next = { ...cur, ...patch, id: cur.id };
      snips.set(id, next);
      return copy(next);
    },
    async deleteSnip(id) {
      snips.delete(id);
      return true;
    },
    async renameSnipCategory(fromKey, display) {
      const cat = normalizeCategory(display);
      if (!cat || !String(fromKey || '')) throw new Error('bad category');
      const rows = [...snips.values()].filter((row) => row.categoryKey === fromKey);
      const existing = [...snips.values()].find((row) => row.categoryKey === cat.key);
      const label = existing ? existing.category : cat.display;
      for (const row of rows) {
        row.categoryKey = cat.key;
        row.category = label;
      }
      return { key: cat.key, display: label, count: rows.length };
    },
    async getAllSkills() { return [...skills.values()].map(copy); },
    async getSkill(slug) { return copy(skills.get(slug)) || null; },
    async putSkill(skill) {
      if (!skill?.slug) throw new TypeError('skill.slug required');
      skills.set(skill.slug, { ...skill });
      return copy(skills.get(skill.slug));
    },
    async deleteSkill(slug) {
      skills.delete(slug);
      return true;
    },
    async getBlob(key) { return blobs.get(key)?.blob || null; },
    async putBlob(key, blob) {
      const prev = blobs.get(key);
      const rev = (Number(prev?.rev) || 0) + 1;
      blobs.set(key, { key, blob, type: blob.type || 'application/octet-stream', size: blob.size || 0, rev, createdAt: Date.now() });
      urls.delete(key);
      return { key, rev };
    },
    async deleteBlob(key) {
      blobs.delete(key);
      urls.delete(key);
      return true;
    },
    async getBlobUrl(key) {
      const rec = blobs.get(key);
      if (!rec?.blob) return null;
      const cached = urls.get(key);
      if (cached && cached.rev === rec.rev) return cached.url;
      const url = `blob:memory/${encodeURIComponent(key)}/${rec.rev}`;
      urls.set(key, { rev: rec.rev, url });
      return url;
    },
    async revokeBlobUrl() {},
    async revokeAllBlobUrls() { urls.clear(); },
    async getMeta(k, fallback = null) { return meta.has(k) ? meta.get(k) : fallback; },
    async setMeta(k, v) { meta.set(k, v); return v; },
    async counts() {
      const rows = [...items.values()];
      return {
        saved: rows.filter((row) => row.state === 'saved').length,
        queued: rows.filter((row) => row.state === 'queued').length,
        discarded: rows.filter((row) => row.state === 'discarded').length,
        snips: snips.size,
        skills: skills.size,
      };
    },
    close() {},
  };
}

function enrichBody(extra = {}) {
  return {
    url: 'https://example.com/',
    urlKey: 'example.com',
    host: 'example.com',
    title: extra.title || 'Example',
    description: extra.description || 'A captured page',
    siteName: 'Example',
    ogImage: '',
    faviconUrl: extra.faviconUrl === undefined ? 'https://cdn.example/favicon.ico' : extra.faviconUrl,
    shotUrl: extra.shotUrl === undefined ? 'https://cdn.example/shot.png' : extra.shotUrl,
    shotSource: extra.shotSource || 'microlink',
    fonts: extra.fonts || [{ family: 'Georgia', role: 'body', custom: false }],
    enrich: extra.enrich || 'done',
    note: extra.note || '',
  };
}

function createHarness({ fetchImpl, downloads = [] } = {}) {
  const store = createMemoryStore();
  const impl = fetchImpl || (async () => jsonResponse(200, enrichBody()));
  const client = createClientApi({
    store,
    fetchImpl: impl,
    geminiKeyStore: createDefaultGeminiKeyStore({ sessionStorageImpl: memoryStorage(), localStorageImpl: memoryStorage() }),
    discoverFeedUrl: '/discover-feed.json',
    analyzeBlobImpl: async () => ANALYSIS,
    downscaleBlobImpl: async () => btoa('jpeg'),
    triggerDownload: async (blob, filename) => {
      downloads.push({ filename, bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type || '' });
    },
  });
  return { store, ...client, downloads };
}

function inspectZip(bytes) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dbweb-zip-'));
  const file = path.join(dir, 'pack.zip');
  try {
    writeFileSync(file, Buffer.from(bytes));
    const py = `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
err = z.testzip()
assert err is None, err
files = {}
for name in z.namelist():
    if name.endswith(('.md', '.json')):
        files[name] = z.read(name).decode('utf-8', 'replace')
print(json.dumps({'names': z.namelist(), 'files': files}))
`;
    const res = spawnSync('python3', ['-c', py, file], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${res.stderr || ''}${res.stdout || ''}`);
    return JSON.parse(res.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function settle(enricher) {
  await enricher.flush();
  await enricher.flush();
}

test('gemini key uses session storage unless persist is set', () => {
  const session = memoryStorage();
  const local = memoryStorage();
  const keys = createDefaultGeminiKeyStore({ sessionStorageImpl: session, localStorageImpl: local });
  assert.equal(keys.get(), '');
  assert.equal(keys.isPersisted(), false);
  keys.set('session-key');
  assert.equal(keys.get(), 'session-key');
  assert.equal(keys.isPersisted(), false);
  assert.equal(session.map.size, 1);
  assert.equal(local.map.size, 0);
  keys.set('kept-key', { persist: true });
  assert.equal(keys.get(), 'kept-key');
  assert.equal(keys.isPersisted(), true);
  assert.equal(session.map.size, 0);
  assert.equal(local.map.size, 1);
  keys.set('again');
  assert.equal(keys.isPersisted(), false);
  assert.equal(local.map.size, 0);
  assert.equal(keys.get(), 'again');
  keys.clear();
  assert.equal(keys.get(), '');
  assert.equal(session.map.size, 0);
  assert.equal(local.map.size, 0);
});

test('POST /add adds, rejects duplicates and invalid links, and revives discarded', async () => {
  const calls = [];
  const { api, getEnricher, store } = createHarness({
    fetchImpl: async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
      if (String(url) === '/api/enrich') return jsonResponse(200, enrichBody());
      if (String(url).startsWith('/api/image')) return pngResponse();
      throw new Error('unexpected ' + url);
    },
  });
  const added = await api('/add', 'POST', {
    urls: ['https://example.com', 'notaurl', 'http://127.0.0.1/secret', 'http://localhost/x'],
  });
  assert.equal(added.results[0].added, true);
  assert.equal(added.results[0].item.host, 'example.com');
  assert.equal(added.results[0].item.enrich, 'pending');
  assert.equal(typeof added.results[0].item.id, 'number');
  assert.equal(added.results[1].error, 'not a valid link');
  assert.equal(added.results[2].error, 'not a valid link');
  assert.equal(added.results[3].error, 'not a valid link');
  assert.equal(added.counts.saved, 1);
  const dup = await api('/add', 'POST', { urls: ['https://www.example.com/'] });
  assert.equal(dup.results[0].duplicate, true);
  assert.equal(dup.results[0].item.host, 'example.com');
  assert.equal((await store.getAllItems()).length, 1);
  await api(`/items/${added.results[0].item.id}/state`, 'POST', { state: 'discarded' });
  const revived = await api('/add', 'POST', { urls: ['https://example.com'] });
  assert.equal(revived.results[0].revived, true);
  assert.equal(revived.results[0].item.state, 'saved');
  assert.equal(revived.counts.saved, 1);
  assert.equal(revived.counts.discarded, 0);
  await settle(getEnricher());
  const board = await api('/items');
  assert.equal(board.items.length, 1);
  assert.equal(board.items[0].enrich, 'done');
  const enrichCalls = calls.filter((call) => call.url === '/api/enrich');
  assert.ok(enrichCalls.length >= 1);
  assert.equal(enrichCalls[0].method, 'POST');
  assert.equal(enrichCalls[0].headers['x-board'], '1');
  assert.equal(enrichCalls[0].headers['content-type'], 'application/json');
  assert.equal(JSON.parse(enrichCalls[0].body).url, board.items[0].url);
});

test('enrich queue finishes done, og/429 partial, image failure, network failure, and recoverStuck', async () => {
  const calls = [];
  let mode = 'done';
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push(u);
    if (u === '/api/enrich') {
      if (mode === 'network') throw new Error('offline');
      if (mode === '429') {
        return jsonResponse(429, enrichBody({
          shotSource: 'og',
          enrich: 'partial',
          note: 'Microlink unavailable; used og:image',
          title: 'Og Title',
          shotUrl: 'https://cdn.example/og.png',
        }));
      }
      if (mode === 'image-fail') {
        return jsonResponse(200, enrichBody({ title: 'Kept Title', shotUrl: 'https://cdn.example/missing.png' }));
      }
      return jsonResponse(200, enrichBody());
    }
    if (u.startsWith('/api/image')) {
      if (mode === 'image-fail' && u.includes('missing.png')) return jsonResponse(404, { error: 'missing' });
      return pngResponse();
    }
    throw new Error('unexpected ' + u);
  };
  const { api, getEnricher, store } = createHarness({ fetchImpl });

  const first = await api('/add', 'POST', { urls: ['https://done.example'] });
  await settle(getEnricher());
  let item = (await api('/items')).items[0];
  assert.equal(item.enrich, 'done');
  assert.equal(item.theme, 'dark');
  assert.equal(item.palette[0].hex, '#112233');
  assert.deepEqual(item.families, ['blue']);
  assert.equal(item.fonts[0].family, 'Georgia');
  assert.equal(item.error, '');
  assert.match(item.shot, /^blob:memory\//);
  assert.match(item.favicon, /^blob:memory\//);
  const raw = await store.getItem(item.id);
  assert.equal(raw.shotBlobKey, 'shot:' + item.id);
  assert.ok(await store.getBlob(raw.shotBlobKey));
  assert.ok(await store.getBlob(raw.faviconBlobKey));
  const shotCall = calls.find((url) => url.includes('/api/image') && url.includes('kind=shot'));
  assert.ok(shotCall);
  assert.match(shotCall, /x-board|kind=shot/);

  mode = '429';
  const second = await api('/add', 'POST', { urls: ['https://og.example'] });
  await settle(getEnricher());
  const partial = (await api('/items')).items.find((row) => row.id === second.results[0].item.id);
  assert.equal(partial.enrich, 'partial');
  assert.equal(partial.title, 'Og Title');
  assert.equal(partial.palette[0].hex, '#112233');
  assert.match(partial.error, /og:image/);

  mode = 'image-fail';
  const third = await api('/add', 'POST', { urls: ['https://nofile.example'] });
  await settle(getEnricher());
  const missed = await store.getItem(third.results[0].item.id);
  assert.equal(missed.state, 'saved');
  assert.equal(missed.enrich, 'partial');
  assert.equal(missed.title, 'Kept Title');
  assert.equal(missed.shotBlobKey || '', '');

  mode = 'network';
  const fourth = await api('/add', 'POST', { urls: ['https://offline.example'] });
  await settle(getEnricher());
  const failed = await store.getItem(fourth.results[0].item.id);
  assert.equal(failed.enrich, 'failed');
  assert.match(failed.error, /offline/);
  assert.equal(failed.state, 'saved');

  mode = 'done';
  const retried = await api(`/items/${failed.id}/retry`, 'POST');
  assert.equal(retried.ok, true);
  await settle(getEnricher());
  assert.equal((await store.getItem(failed.id)).enrich, 'done');

  const patched = await api(`/items/${first.results[0].item.id}`, 'PATCH', {
    favourite: true,
    note: 'hello',
    tags: [' Type ', 'type', ''],
  });
  assert.equal(patched.item.favourite, true);
  assert.equal(patched.item.note, 'hello');
  assert.deepEqual(patched.item.tags, ['type']);

  await api(`/items/${fourth.results[0].item.id}`, 'DELETE');
  assert.equal(await store.getItem(failed.id), null);
  assert.equal((await api('/items')).items.some((row) => row.id === failed.id), false);

  const stuckStore = createMemoryStore();
  const stuck = await stuckStore.addItem({
    url: 'https://stuck.example/',
    urlKey: 'stuck.example',
    host: 'stuck.example',
    title: 'stuck.example',
    state: 'saved',
    enrich: 'running',
    error: 'interrupted',
    savedAt: Date.now(),
    palette: [],
    families: [],
    fonts: [],
    tags: [],
    note: '',
    favourite: false,
  });
  const seen = [];
  const enricher = createEnrichClient({
    store: stuckStore,
    fetchImpl: async (url) => {
      if (String(url) === '/api/enrich') return jsonResponse(200, enrichBody({ title: 'Recovered' }));
      if (String(url).startsWith('/api/image')) return pngResponse();
      throw new Error('unexpected ' + url);
    },
    analyzeBlobImpl: async () => ANALYSIS,
    onUpdate: (row) => { if (row) seen.push(row.enrich); },
  });
  await settle(enricher);
  const recovered = await stuckStore.getItem(stuck.id);
  assert.equal(recovered.enrich, 'done');
  assert.equal(recovered.title, 'Recovered');
  assert.ok(seen.includes('pending'));
  assert.ok(seen.includes('done'));
  assert.equal(enricher.isWorking(), false);
});

test('enrichment stays at concurrency 2', async () => {
  const store = createMemoryStore();
  let active = 0;
  let max = 0;
  const waiting = [];
  const fetchImpl = async (url) => {
    if (String(url) !== '/api/enrich') return pngResponse();
    active += 1;
    max = Math.max(max, active);
    await new Promise((resolve) => { waiting.push(resolve); });
    active -= 1;
    return jsonResponse(200, enrichBody({ shotUrl: '', faviconUrl: '', enrich: 'partial', title: 'Queued' }));
  };
  const enricher = createEnrichClient({ store, fetchImpl, analyzeBlobImpl: async () => null });
  await enricher.flush();
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const row = await store.addItem({
      url: `https://c${i}.example/`,
      urlKey: `c${i}.example`,
      host: `c${i}.example`,
      title: `c${i}.example`,
      state: 'saved',
      enrich: 'pending',
      savedAt: Date.now(),
    });
    ids.push(row.id);
    enricher.enqueue(row.id);
  }
  for (let i = 0; i < 20 && waiting.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(waiting.length, 2);
  assert.equal(max, 2);
  waiting.shift()();
  for (let i = 0; i < 20 && waiting.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(max, 2);
  while (waiting.length) waiting.shift()();
  await enricher.flush();
  for (const id of ids) assert.equal((await store.getItem(id)).enrich, 'partial');
});

test('Discover seeds once, swipes in isolation, and caches previews without Microlink', async () => {
  const calls = [];
  const feed = [
    {
      url: 'https://alpha.example/',
      urlKey: 'alpha.example',
      host: 'alpha.example',
      title: 'Alpha',
      description: 'Alpha description',
      source: 'gallery',
      sourceUrl: 'https://gallery.example/alpha',
      shotUrl: 'https://cdn.example/alpha.png',
      faviconUrl: 'https://alpha.example/favicon.ico',
    },
    {
      url: 'https://beta.example/',
      urlKey: 'beta.example',
      host: 'beta.example',
      title: 'Beta',
      description: 'Beta description',
      source: 'gallery',
      sourceUrl: 'https://gallery.example/beta',
      shotUrl: 'https://cdn.example/beta.png',
      faviconUrl: 'https://beta.example/favicon.ico',
    },
    {
      url: 'https://kept.example/',
      urlKey: 'kept.example',
      host: 'kept.example',
      title: 'Kept Title',
      description: 'Kept Description',
      source: 'gallery',
      sourceUrl: 'https://gallery.example/kept',
      shotUrl: 'https://cdn.example/missing.png',
      faviconUrl: 'https://kept.example/favicon.ico',
    },
    {
      url: 'https://gamma.example/',
      urlKey: 'gamma.example',
      host: 'gamma.example',
      title: 'Gamma',
      description: 'Gamma description',
      source: 'gallery',
      sourceUrl: 'https://gallery.example/gamma',
      shotUrl: 'https://cdn.example/gamma.png',
      faviconUrl: '',
    },
  ];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: opts.headers || {}, method: opts.method || 'GET' });
    if (u === '/discover-feed.json') return jsonResponse(200, { items: feed });
    if (u.startsWith('/api/enrich')) throw new Error('microlink should not run for discover');
    if (u.includes('missing.png') || u.includes('kind=icon')) return jsonResponse(404, { error: 'missing' });
    if (u.startsWith('/api/image')) return pngResponse();
    throw new Error('unexpected ' + u);
  };
  const { api, getEnricher, store } = createHarness({ fetchImpl });
  const deck = await api('/queue?limit=6');
  assert.equal(deck.items.length, 4);
  assert.equal(deck.counts.queued, 4);
  for (const card of deck.items) {
    assert.equal(typeof card.id, 'number');
    assert.ok(Number.isInteger(card.id));
    assert.match(card.shot, /^\/api\/image\?url=.*&kind=shot$/);
  }
  assert.deepEqual(deck.items.map((card) => card.host), ['alpha.example', 'beta.example', 'kept.example', 'gamma.example']);
  const again = await api('/queue?limit=1');
  assert.equal(again.items.length, 1);
  assert.equal(again.items[0].id, deck.items[0].id);
  assert.equal(calls.filter((call) => call.url === '/discover-feed.json').length, 1);

  const alpha = deck.items[0];
  const beta = deck.items[1];
  const kept = deck.items[2];
  const gamma = deck.items[3];
  const saved = await api(`/items/${alpha.id}/state`, 'POST', { state: 'saved', favourite: false });
  assert.equal(saved.item.state, 'saved');
  assert.equal(saved.item.favourite, false);
  await settle(getEnricher());
  const alphaRaw = await store.getItem(alpha.id);
  assert.equal(alphaRaw.state, 'saved');
  assert.equal(alphaRaw.enrich, 'done');
  assert.equal(alphaRaw.palette[0].hex, '#112233');
  assert.equal(alphaRaw.shotBlobKey, 'shot:' + alpha.id);
  assert.equal(calls.filter((call) => call.url.startsWith('/api/enrich')).length, 0);
  assert.ok(calls.some((call) => call.url.includes('kind=shot') && call.url.includes(encodeURIComponent('https://cdn.example/alpha.png')) && call.headers['x-board'] === '1'));

  const failedSave = await api(`/items/${kept.id}/state`, 'POST', { state: 'saved', favourite: true });
  assert.equal(failedSave.item.state, 'saved');
  assert.equal(failedSave.item.title, 'Kept Title');
  await settle(getEnricher());
  const keptRaw = await store.getItem(kept.id);
  assert.equal(keptRaw.state, 'saved');
  assert.equal(keptRaw.enrich, 'partial');
  assert.equal(keptRaw.title, 'Kept Title');
  assert.equal(keptRaw.description, 'Kept Description');
  assert.equal(keptRaw.host, 'kept.example');
  assert.equal(keptRaw.shotBlobKey || '', '');
  assert.equal(calls.filter((call) => call.url.startsWith('/api/enrich')).length, 0);

  await api(`/items/${beta.id}/state`, 'POST', { state: 'discarded', favourite: false });
  const undone = await api(`/items/${alpha.id}/state`, 'POST', { state: 'queued' });
  assert.equal(undone.item.state, 'queued');
  assert.equal((await store.getItem(beta.id)).state, 'discarded');
  assert.equal((await store.getItem(gamma.id)).state, 'queued');
  assert.equal((await store.getItem(kept.id)).state, 'saved');
  const after = await api('/queue?limit=6');
  assert.deepEqual(after.items.map((card) => card.id).sort((a, b) => a - b), [alpha.id, gamma.id].sort((a, b) => a - b));
  assert.equal(after.counts.queued, 2);
  assert.equal(after.counts.saved, 1);
  assert.equal(after.counts.discarded, 1);

  await api(`/items/${alpha.id}/state`, 'POST', { state: 'discarded' });
  await api(`/items/${gamma.id}/state`, 'POST', { state: 'discarded' });
  assert.equal((await store.counts()).queued, 0);
  await api('/queue?limit=6');
  assert.equal(calls.filter((call) => call.url === '/discover-feed.json').length, 1);
});

test('POST /finder/run uses /api/discover and falls back to the static feed', async () => {
  const calls = [];
  let failDiscover = true;
  let api;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: opts.headers || {} });
    if (u === '/api/discover?refresh=1') {
      const status = await api('/status');
      assert.equal(status.finder.running, true);
      assert.equal(typeof status.finder.startedAt, 'number');
      assert.equal(opts.headers['x-board'], '1');
      if (failDiscover) return jsonResponse(500, { error: 'down' });
      return jsonResponse(200, {
        items: [{
          url: 'https://live.example/',
          urlKey: 'live.example',
          host: 'live.example',
          title: 'Live',
          description: 'From the refresh',
          source: 'live',
          sourceUrl: 'https://gallery.example/live',
          shotUrl: 'https://cdn.example/live.png',
          faviconUrl: '',
        }],
      });
    }
    if (u === '/discover-feed.json') {
      return jsonResponse(200, {
        items: [{
          url: 'https://static.example/',
          urlKey: 'static.example',
          host: 'static.example',
          title: 'Static',
          description: 'From the file',
          source: 'feed',
          sourceUrl: 'https://gallery.example/static',
          shotUrl: '',
          faviconUrl: '',
        }],
      });
    }
    throw new Error('unexpected ' + u);
  };
  const client = createHarness({ fetchImpl });
  api = client.api;
  const first = await api('/finder/run', 'POST');
  assert.equal(first.ok, true);
  assert.equal(first.added, 1);
  assert.equal(first.counts.finder.running, false);
  assert.equal(typeof first.counts.finder.finishedAt, 'number');
  assert.equal(first.counts.queued, 1);
  const seeded = await api('/queue?limit=6');
  assert.equal(seeded.items[0].host, 'static.example');
  assert.equal(seeded.items[0].enrich, 'partial');
  assert.equal(calls.filter((call) => call.url === '/discover-feed.json').length, 1);

  failDiscover = false;
  const second = await api('/finder/run', 'POST');
  assert.equal(second.added, 1);
  assert.equal(second.counts.queued, 2);
  assert.equal(calls.filter((call) => call.url === '/discover-feed.json').length, 1);
  assert.equal(calls.filter((call) => call.url === '/api/discover?refresh=1').length, 2);
});

test('snips support crud, nobg replacement, rename, groups, and download', async () => {
  const downloads = [];
  const { api, downloadSnip, store } = createHarness({ downloads });
  const created = await api('/snips', 'POST', {
    category: 'logo',
    image: pngDataUrl(),
    palette: [{ hex: '#abcdef' }],
    sourceUrl: 'https://example.com/path',
    sourceHost: 'example.com',
    sourceTitle: 'Example',
    note: 'first',
  });
  assert.equal(created.snip.category, 'Logos');
  assert.equal(created.snip.categoryKey, 'logo');
  assert.match(created.snip.image, /^blob:memory\//);
  assert.equal(created.snip.nobg, '');
  assert.equal(created.counts.snips, 1);
  const firstUrl = created.snip.image;
  const again = await api('/snips');
  assert.equal(again.snips[0].image, firstUrl);

  const nobg = await api(`/snips/${created.snip.id}/nobg`, 'POST', { image: pngDataUrl(), method: 'flat' });
  assert.match(nobg.snip.nobg, /^blob:memory\//);
  assert.equal(nobg.snip.nobgMethod, 'flat');
  const replaced = await api(`/snips/${created.snip.id}/nobg`, 'POST', { image: pngDataUrl(), method: 'photo' });
  assert.notEqual(replaced.snip.nobg, nobg.snip.nobg);
  assert.match(replaced.snip.nobg, /\/2$/);

  await downloadSnip(created.snip, 'original');
  await downloadSnip({ ...created.snip, nobgBlobKey: 'snip-nobg:' + created.snip.id, categoryKey: 'logo' }, 'nobg');
  assert.equal(downloads[0].filename, 'example-com-logo.png');
  assert.equal(downloads[1].filename, 'example-com-logo-nobg.png');
  assert.equal(downloads[0].bytes.length, PNG_BYTES.length);

  const patched = await api(`/snips/${created.snip.id}`, 'PATCH', { category: 'button', showNobg: true, note: 'moved' });
  assert.equal(patched.snip.category, 'Buttons');
  assert.equal(patched.snip.categoryKey, 'button');
  assert.equal(patched.snip.showNobg, true);
  assert.equal(patched.snip.note, 'moved');

  await api('/snips', 'POST', { category: 'logo', image: pngDataUrl(), sourceHost: 'alpha.example' });
  await api('/snips', 'POST', { category: 'logos', image: pngDataUrl(), sourceHost: 'beta.example' });
  const listed = await api('/snips');
  assert.equal(listed.groups[0].key, 'logo');
  assert.equal(listed.groups[0].snips.length, 2);
  assert.equal(listed.groups[1].key, 'button');
  assert.deepEqual(listed.categories, [
    { key: 'logo', display: 'Logos', count: 2 },
    { key: 'button', display: 'Buttons', count: 1 },
  ]);
  assert.equal(listed.counts.snips, 3);

  const renamed = await api('/snips/rename-category', 'POST', { fromKey: 'logo', display: 'Icons' });
  assert.equal(renamed.ok, true);
  const after = await api('/snips');
  assert.equal(after.groups[0].key, 'icon');
  assert.equal(after.groups[0].display, 'Icons');
  assert.equal(after.groups[0].snips.length, 2);
  assert.equal(after.categories[0].count, 2);

  const doomed = after.groups[0].snips[0];
  const removed = await api(`/snips/${doomed.id}`, 'DELETE');
  assert.equal(removed.ok, true);
  assert.equal(await store.getBlob(doomed.imageBlobKey), null);
  assert.equal((await api('/snips')).counts.snips, 2);
});

test('POST /export zip contains the board files and no Gemini key', async () => {
  const downloads = [];
  const { api, geminiKeyStore, getEnricher } = createHarness({
    downloads,
    fetchImpl: async (url) => {
      if (String(url) === '/api/enrich') {
        return jsonResponse(200, enrichBody({ title: 'Export Site', description: 'Export about' }));
      }
      if (String(url).startsWith('/api/image')) return pngResponse();
      throw new Error('unexpected ' + url);
    },
  });
  geminiKeyStore.set(SECRET, { persist: true });
  const added = await api('/add', 'POST', { urls: ['https://export.example'] });
  await settle(getEnricher());
  await api(`/items/${added.results[0].item.id}`, 'PATCH', { favourite: true, note: 'starred', tags: ['editorial'] });
  const snip = await api('/snips', 'POST', {
    itemId: added.results[0].item.id,
    category: 'logo',
    image: pngDataUrl(),
    sourceHost: 'export.example',
    sourceTitle: 'Export Site',
    svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  });
  await api(`/snips/${snip.snip.id}/nobg`, 'POST', { image: pngDataUrl(), method: 'flat' });
  const exported = await api('/export', 'POST');
  assert.equal(exported.ok, true);
  assert.match(exported.filename, /^design-board-\d{4}-\d{2}-\d{2}\.zip$/);
  assert.equal(exported.count, 1);
  assert.equal(exported.snips, 1);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, exported.filename);
  assert.equal(Buffer.from(downloads[0].bytes).includes(Buffer.from(SECRET)), false);
  const zip = inspectZip(downloads[0].bytes);
  assert.ok(zip.names.includes('design-board.md'));
  assert.ok(zip.names.includes('design-board.json'));
  assert.ok(zip.names.some((name) => name.startsWith('shots/')));
  assert.ok(zip.names.some((name) => name.startsWith('snips/') && name.endsWith('.png')));
  assert.ok(zip.names.some((name) => name.includes('-nobg.png')));
  const doc = JSON.parse(zip.files['design-board.json']);
  assert.equal(doc.sites[0].title, 'Export Site');
  assert.equal(doc.sites[0].favourite, true);
  assert.equal(doc.sites.length, 1);
  assert.equal(doc.snips.length, 1);
  assert.equal(JSON.stringify(doc).includes(SECRET), false);
  assert.equal(zip.files['design-board.md'].includes('Export Site'), true);
  assert.equal(zip.files['design-board.md'].includes(SECRET), false);
});

test('skills generate, list, download, and surface Gemini 429 for a free-draft fallback', async () => {
  const downloads = [];
  const calls = [];
  const { api, downloadSkillZip, geminiKeyStore, getEnricher, store } = createHarness({
    downloads,
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, headers: opts.headers || {} });
      if (u === '/api/enrich') return jsonResponse(200, enrichBody({ title: 'SCRAPED-TITLE-DO-NOT-LEAK' }));
      if (u.startsWith('/api/image')) return pngResponse();
      if (u.includes('generativelanguage.googleapis.com')) {
        assert.equal(opts.headers['x-goog-api-key'], SECRET);
        assert.equal(u.includes(SECRET), false);
        return jsonResponse(429, { error: { message: 'quota' } });
      }
      throw new Error('unexpected ' + u);
    },
  });
  const added = await api('/add', 'POST', { urls: ['https://skill.example'] });
  await settle(getEnricher());
  const itemId = added.results[0].item.id;
  await api('/snips', 'POST', {
    itemId,
    category: 'logo',
    image: pngDataUrl(),
    sourceHost: 'skill.example',
  });
  const stages = [];
  const generated = await api('/skills/generate', 'POST', {
    itemIds: [itemId],
    includeSnips: true,
    name: 'Editorial',
    mode: 'deterministic',
  }, { onStage: (stage) => stages.push(stage) });
  assert.equal(generated.slug, 'style-editorial');
  assert.equal(generated.synthesisMode, 'deterministic-draft');
  assert.match(generated.skillMd, /Visual Direction/);
  assert.equal(generated.sourcesMd.includes('SCRAPED-TITLE-DO-NOT-LEAK'), false);
  assert.match(generated.starterPrompt, /style-editorial/);
  assert.deepEqual(stages, ['drafting']);
  assert.equal(JSON.stringify(generated).includes(SECRET), false);

  const other = await api('/skills/generate', 'POST', {
    itemIds: [itemId],
    name: 'Alpine',
    mode: 'deterministic',
  });
  await store.putSkill({ ...(await store.getSkill(generated.slug)), createdAt: 10 });
  await store.putSkill({ ...(await store.getSkill(other.slug)), createdAt: 20 });
  const listed = await api('/skills');
  assert.deepEqual(listed.skills.map((skill) => skill.slug), ['style-alpine', 'style-editorial']);
  const one = await api('/skills/style-editorial');
  assert.equal(one.skill.slug, 'style-editorial');
  assert.match(one.skill.starterPrompt, /style-editorial/);

  geminiKeyStore.set(SECRET);
  await assert.rejects(
    () => api('/skills/generate', 'POST', { itemIds: [itemId], name: 'Gemini', mode: 'gemini' }),
    (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.canFallbackDeterministic, true);
      return true;
    },
  );
  assert.equal((await api('/skills')).skills.length, 2);
  assert.equal(calls.some((call) => call.url.includes('generativelanguage.googleapis.com')), true);

  const zipped = await downloadSkillZip('style-editorial');
  assert.equal(zipped.filename, 'style-editorial.zip');
  const zip = inspectZip(downloads.at(-1).bytes);
  assert.ok(zip.names.includes('style-editorial/SKILL.md'));
  assert.ok(zip.names.includes('style-editorial/sources.md'));
  assert.ok(zip.names.includes('style-editorial/manifest.json'));
  assert.ok(zip.names.some((name) => name.startsWith('style-editorial/assets/')));
  assert.equal(zip.files['style-editorial/sources.md'].includes('SCRAPED-TITLE-DO-NOT-LEAK'), false);
  assert.equal(zip.files['style-editorial/manifest.json'].includes(SECRET), false);
  assert.equal(Buffer.from(downloads.at(-1).bytes).includes(Buffer.from(SECRET)), false);

  assert.equal((await api('/skills/style-editorial', 'DELETE')).ok, true);
  await assert.rejects(() => api('/skills/style-editorial'), (err) => err.status === 404);
});
