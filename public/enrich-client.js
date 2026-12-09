// Background enrichment for pasted links and pre-enriched Discover saves.
// Pure ESM: no Node built-ins, so browsers and node --test can import this file directly.

import { analyzeImageBlob } from './analyze-pixels.js';

const BOARD_HEADERS = { 'x-board': '1' };

function clip(value, max = 300) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function imageProxyUrl(remoteUrl, kind) {
  return '/api/image?url=' + encodeURIComponent(remoteUrl) + '&kind=' + kind;
}

async function readJson(res) {
  if (!res || typeof res.json !== 'function') return {};
  try {
    const data = await res.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

async function fetchImage(fetchImpl, remoteUrl, kind) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
  const res = await fetchImpl(imageProxyUrl(remoteUrl, kind), { headers: { ...BOARD_HEADERS } });
  if (!res || !res.ok) {
    const err = new Error('image HTTP ' + (res && res.status ? res.status : 0));
    err.status = res && res.status ? res.status : 0;
    throw err;
  }
  if (typeof res.blob === 'function') {
    const blob = await res.blob();
    if (!blob) throw new Error('empty image');
    return blob;
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = await res.arrayBuffer();
    const type = res.headers && typeof res.headers.get === 'function'
      ? (res.headers.get('content-type') || 'application/octet-stream')
      : 'application/octet-stream';
    return new Blob([buf], { type });
  }
  throw new Error('unreadable image');
}

function decideEnrich({ http429, ok, shotSource, apiEnrich, shotOk, analysis, hasText }) {
  if (!ok && !http429) return (shotOk || hasText) ? 'partial' : 'failed';
  if (http429) return (shotOk || hasText) ? 'partial' : 'failed';
  if (shotSource === 'og' || apiEnrich === 'partial') return (shotOk || hasText) ? 'partial' : 'failed';
  if (shotOk && analysis && apiEnrich !== 'failed') return 'done';
  if (shotOk || hasText) return 'partial';
  return 'failed';
}

/**
 * Cache a Discover card's preview images without calling /api/enrich.
 * A failed preview shot keeps the item saved as enrich `partial`.
 */
export async function cachePreviewShot(item, {
  store,
  fetchImpl,
  analyzeBlobImpl = analyzeImageBlob,
} = {}) {
  if (!item || item.id == null || !store) return null;
  const patch = { updatedAt: Date.now() };
  try {
    if (!item.previewShotUrl) {
      patch.enrich = 'partial';
      patch.error = 'no preview shot';
    } else {
      let blob = null;
      try {
        blob = await fetchImage(fetchImpl, item.previewShotUrl, 'shot');
      } catch (err) {
        patch.enrich = 'partial';
        patch.error = clip(err?.message || 'preview shot unavailable');
      }
      if (blob) {
        await store.putBlob('shot:' + item.id, blob);
        patch.shotBlobKey = 'shot:' + item.id;
        let analysis = null;
        try {
          analysis = typeof analyzeBlobImpl === 'function' ? await analyzeBlobImpl(blob) : null;
        } catch {
          analysis = null;
        }
        if (analysis) {
          patch.palette = analysis.palette || [];
          patch.families = analysis.families || [];
          patch.theme = analysis.theme || '';
          patch.enrich = 'done';
          patch.error = '';
        } else {
          patch.enrich = 'partial';
          patch.error = patch.error || 'palette unavailable';
        }
      }
    }
    if (item.previewFaviconUrl) {
      try {
        const fav = await fetchImage(fetchImpl, item.previewFaviconUrl, 'icon');
        if (fav) {
          await store.putBlob('fav:' + item.id, fav);
          patch.faviconBlobKey = 'fav:' + item.id;
        }
      } catch {
        /* favicon is best-effort */
      }
    }
    return await store.updateItem(item.id, patch);
  } catch (err) {
    try {
      return await store.updateItem(item.id, {
        enrich: 'partial',
        error: clip(err?.message || 'preview cache failed'),
        updatedAt: Date.now(),
      });
    } catch {
      return null;
    }
  }
}

export function createEnrichClient({
  store,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  analyzeBlobImpl = analyzeImageBlob,
  concurrency = 2,
  onUpdate,
} = {}) {
  const limit = Number.isFinite(concurrency) && concurrency > 0 ? Math.floor(concurrency) : 2;
  const queue = [];
  const jobs = new Map();
  const inflight = new Set();
  let active = 0;

  function isWorking() {
    return active > 0 || queue.length > 0;
  }

  function track(promise) {
    inflight.add(promise);
    promise.finally(() => { inflight.delete(promise); });
    return promise;
  }

  async function save(id, patch) {
    if (!store) return null;
    const next = await store.updateItem(id, { ...patch, updatedAt: Date.now() });
    if (next) onUpdate?.(next);
    return next;
  }

  async function runEnrich(id) {
    if (!store) return;
    const item = await store.getItem(id);
    if (!item) return;
    await save(id, { enrich: 'running', error: '' });
    if (typeof fetchImpl !== 'function') {
      await save(id, { enrich: 'failed', error: 'fetch unavailable' });
      return;
    }
    let res;
    try {
      res = await fetchImpl('/api/enrich', {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ url: item.url }),
      });
    } catch (err) {
      await save(id, { enrich: 'failed', error: clip(err?.message || 'network error') || 'network error' });
      return;
    }
    try {
      const data = await readJson(res);
      const status = res && res.status != null ? Number(res.status) : 0;
      const http429 = status === 429;
      const ok = !!(res && res.ok);
      let analysis = null;
      let shotOk = false;
      let imageFailed = false;
      let imageError = '';
      if (data.shotUrl && (ok || http429)) {
        try {
          const blob = await fetchImage(fetchImpl, data.shotUrl, 'shot');
          await store.putBlob('shot:' + item.id, blob);
          shotOk = true;
          try {
            analysis = typeof analyzeBlobImpl === 'function' ? await analyzeBlobImpl(blob) : null;
          } catch {
            analysis = null;
          }
        } catch (err) {
          imageFailed = true;
          imageError = err?.message || 'image failed';
        }
      }
      let faviconBlobKey = item.faviconBlobKey || '';
      if (data.faviconUrl && (ok || http429)) {
        try {
          const fav = await fetchImage(fetchImpl, data.faviconUrl, 'icon');
          if (fav) {
            await store.putBlob('fav:' + item.id, fav);
            faviconBlobKey = 'fav:' + item.id;
          }
        } catch {
          /* favicon is best-effort */
        }
      }
      const title = data.title || item.title || item.host || '';
      const description = data.description != null && data.description !== ''
        ? data.description
        : (item.description || '');
      const hasText = !!(title || description || data.siteName);
      const enrich = decideEnrich({
        http429,
        ok,
        shotSource: data.shotSource || '',
        apiEnrich: data.enrich || '',
        shotOk,
        analysis,
        hasText,
      });
      const error = enrich === 'done'
        ? ''
        : clip(data.note || data.error || (http429 ? 'rate limited' : imageFailed ? imageError : 'enrichment failed'))
          || (enrich === 'failed' ? 'enrichment failed' : '');
      await save(id, {
        title,
        description,
        siteName: data.siteName || item.siteName || '',
        fonts: Array.isArray(data.fonts) ? data.fonts : (Array.isArray(item.fonts) ? item.fonts : []),
        palette: analysis ? (analysis.palette || []) : (Array.isArray(item.palette) ? item.palette : []),
        families: analysis ? (analysis.families || []) : (Array.isArray(item.families) ? item.families : []),
        theme: analysis ? (analysis.theme || '') : (item.theme || ''),
        shotBlobKey: shotOk ? ('shot:' + item.id) : (item.shotBlobKey || ''),
        faviconBlobKey,
        ogImage: data.ogImage || item.ogImage || '',
        enrich,
        error,
      });
    } catch (err) {
      try {
        await save(id, { enrich: 'failed', error: clip(err?.message || 'enrichment failed') || 'enrichment failed' });
      } catch {
        /* never surface a background failure */
      }
    }
  }

  async function runPreview(id) {
    if (!store) return;
    const item = await store.getItem(id);
    if (!item) return;
    const next = await cachePreviewShot(item, { store, fetchImpl, analyzeBlobImpl });
    if (next) onUpdate?.(next);
  }

  function pump() {
    while (active < limit && queue.length) {
      const job = queue.shift();
      active += 1;
      const promise = (async () => {
        try {
          if (job.kind === 'preview') await runPreview(job.id);
          else await runEnrich(job.id);
        } catch {
          /* background jobs never reject the page */
        }
      })();
      inflight.add(promise);
      promise.finally(() => {
        inflight.delete(promise);
        active -= 1;
        if (job.again) {
          job.again = false;
          queue.push(job);
        } else {
          jobs.delete(job.key);
        }
        pump();
      });
    }
  }

  function schedule(kind, id) {
    if (id == null || id === '') return;
    const key = kind + ':' + id;
    const existing = jobs.get(key);
    if (existing) {
      if (!queue.includes(existing)) existing.again = true;
      return;
    }
    const job = { kind, id, key, again: false };
    jobs.set(key, job);
    queue.push(job);
    pump();
  }

  function enqueue(id) {
    schedule('enrich', id);
  }

  function enqueuePreviewCache(id) {
    schedule('preview', id);
  }

  function flush() {
    pump();
    if (!isWorking() && inflight.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const spin = () => {
        pump();
        if (!isWorking() && inflight.size === 0) {
          resolve();
          return;
        }
        const batch = [...inflight];
        if (!batch.length) {
          queueMicrotask(spin);
          return;
        }
        Promise.all(batch).then(() => queueMicrotask(spin), () => queueMicrotask(spin));
      };
      spin();
    });
  }

  function recoverStuck() {
    const promise = (async () => {
      if (!store || typeof store.getAllItems !== 'function') return;
      let items = [];
      try { items = await store.getAllItems(); }
      catch { return; }
      for (const item of items || []) {
        if (!item || item.enrich !== 'running') continue;
        try {
          const next = await store.updateItem(item.id, { enrich: 'pending', updatedAt: Date.now() });
          if (next) onUpdate?.(next);
        } catch {
          /* still enqueue so the capture can finish */
        }
        enqueue(item.id);
      }
    })().catch(() => {});
    return track(promise);
  }

  recoverStuck();

  return { enqueue, enqueuePreviewCache, recoverStuck, isWorking, flush };
}
