import { checkSameOrigin, normalizePublicUrl, safeFetch, validatePublicUrl } from '../lib/ssrf.mjs';
import { extractDeclaredFonts, parseMeta, pickIcons } from '../lib/meta.mjs';

const BODY_LIMIT = 16 * 1024;
const HTML_MAX_BYTES = 1_500_000;
const HTML_TIMEOUT_MS = 4000;
const SHOT_MAX_BYTES = 256_000;
const SHOT_TIMEOUT_MS = 6500;

function sizeError() {
  const err = new Error('body too large');
  err.code = 'EBODYSIZE';
  return err;
}

function bodyError(message) {
  const err = new Error(message);
  err.code = 'EBODY';
  return err;
}

function headerRaw(headers, name) {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === want) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function isParsedObject(body) {
  if (!body || typeof body !== 'object') return false;
  if (Buffer.isBuffer(body) || Array.isArray(body) || body instanceof Uint8Array) return false;
  if (typeof body[Symbol.asyncIterator] === 'function') return false;
  return true;
}

async function readLimitedBytes(source) {
  if (typeof source === 'string') return Buffer.from(source);
  if (Buffer.isBuffer(source)) return source;
  if (source instanceof Uint8Array) return Buffer.from(source);
  if (source && typeof source[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let size = 0;
    for await (const chunk of source) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
      size += buf.length;
      if (size > BODY_LIMIT) throw sizeError();
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }
  throw bodyError('missing url');
}

async function readJsonBody(req) {
  const declared = Number(headerRaw(req?.headers, 'content-length'));
  if (Number.isFinite(declared) && declared > BODY_LIMIT) throw sizeError();
  const body = req?.body;
  if (Array.isArray(body)) throw bodyError('invalid json');
  if (isParsedObject(body)) return body;
  const bytes = await readLimitedBytes(body == null ? req : body);
  if (bytes.length > BODY_LIMIT) throw sizeError();
  const text = bytes.toString('utf8');
  if (!text.trim()) throw bodyError('missing url');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw bodyError('invalid json'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw bodyError('invalid json');
  return parsed;
}

function startFetch(fetchImpl, url, options) {
  try {
    return Promise.resolve(fetchImpl(url, options));
  } catch (err) {
    return Promise.reject(err);
  }
}

function publicUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  return validatePublicUrl(raw)?.url || '';
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value == null) return Buffer.alloc(0);
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(String(value));
}

function pageFrom(result, fallbackUrl) {
  const blank = {
    ok: false,
    url: fallbackUrl,
    title: '',
    description: '',
    siteName: '',
    ogImage: '',
    faviconUrl: '',
    fonts: [],
  };
  if (!result || result.ok !== true) return blank;
  const finalUrl = publicUrl(result.url) || fallbackUrl;
  const html = asBuffer(result.buffer).toString('utf8');
  const meta = parseMeta(html, finalUrl);
  let faviconUrl = '';
  for (const href of pickIcons(meta.icons, finalUrl)) {
    const safe = publicUrl(href);
    if (safe) {
      faviconUrl = safe;
      break;
    }
  }
  return {
    ok: true,
    url: finalUrl,
    title: meta.title || '',
    description: meta.description || '',
    siteName: meta.siteName || '',
    ogImage: publicUrl(meta.ogImage),
    faviconUrl,
    fonts: extractDeclaredFonts(html),
  };
}

function screenshotUrl(result) {
  if (!result || result.ok !== true) return '';
  let parsed;
  try { parsed = JSON.parse(asBuffer(result.buffer).toString('utf8')); } catch { return ''; }
  const url = parsed?.data?.screenshot?.url;
  return publicUrl(typeof url === 'string' ? url : '');
}

function describe(enrich, shotSource, htmlOk) {
  if (enrich === 'failed') return 'Enrichment failed';
  if (shotSource === 'og') return 'Microlink unavailable; used og:image';
  if (!htmlOk) return 'Page metadata unavailable';
  if (shotSource === 'none') return 'Screenshot unavailable';
  return '';
}

function settlePair(htmlPromise, microPromise, budget, signal) {
  const slots = { html: null, micro: null };
  const watch = (key, promise) => {
    promise.then(
      (value) => { slots[key] = { status: 'fulfilled', value }; },
      (reason) => { slots[key] = { status: 'rejected', reason }; },
    );
  };
  watch('html', htmlPromise);
  watch('micro', microPromise);
  let timer;
  const done = Promise.allSettled([htmlPromise, microPromise]).then((results) => {
    slots.html = results[0];
    slots.micro = results[1];
  });
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      signal.abort();
      resolve();
    }, budget);
  });
  return Promise.race([done, deadline]).finally(() => clearTimeout(timer)).then(() => slots);
}

function sendJson(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
}

export function createHandler({
  requestImpl,
  lookupImpl,
  validateImpl,
  assertPublicHostImpl,
  safeFetchImpl = safeFetch,
  microlinkBase = 'https://api.microlink.io',
  totalBudgetMs = 8500,
} = {}) {
  return async function handler(req, res) {
    if (String(req?.method || '').toUpperCase() !== 'POST') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    const gate = checkSameOrigin(req, { requireHeader: true });
    if (!gate.ok) return sendJson(res, 403, { error: gate.reason || 'forbidden' });

    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      if (err?.code === 'EBODYSIZE') return sendJson(res, 413, { error: 'body too large' });
      const message = err?.message === 'missing url' ? 'missing url' : 'invalid json';
      return sendJson(res, 400, { error: message });
    }

    if (!payload || typeof payload.url !== 'string' || !payload.url.trim()) {
      return sendJson(res, 400, { error: 'missing url' });
    }
    const norm = normalizePublicUrl(payload.url);
    if (!norm) return sendJson(res, 400, { error: 'invalid url' });

    const budget = Number(totalBudgetMs);
    const controller = new AbortController();
    const shared = {
      signal: controller.signal,
      requestImpl,
      lookupImpl,
      validateImpl,
      assertPublicHostImpl,
    };
    const microUrl = `${microlinkBase}/?url=${encodeURIComponent(norm.url)}&screenshot=true&meta=false&viewport.width=1440&viewport.height=900`;
    const htmlPromise = startFetch(safeFetchImpl, norm.url, {
      ...shared,
      timeoutMs: Math.min(HTML_TIMEOUT_MS, budget),
      maxBytes: HTML_MAX_BYTES,
      truncateOnMaxBytes: true,
    });
    const microPromise = startFetch(safeFetchImpl, microUrl, {
      ...shared,
      timeoutMs: Math.min(SHOT_TIMEOUT_MS, budget),
      maxBytes: SHOT_MAX_BYTES,
    });
    const slots = await settlePair(htmlPromise, microPromise, budget, controller);

    const htmlValue = slots.html?.status === 'fulfilled' ? slots.html.value : null;
    const microValue = slots.micro?.status === 'fulfilled' ? slots.micro.value : null;
    const page = pageFrom(htmlValue, norm.url);
    const microShot = screenshotUrl(microValue);
    let shotUrl = microShot;
    let shotSource = microShot ? 'microlink' : 'none';
    if (!shotUrl && page.ogImage) {
      shotUrl = page.ogImage;
      shotSource = 'og';
    }
    const enrich = page.ok && shotUrl ? 'done' : (page.ok || shotUrl ? 'partial' : 'failed');
    return sendJson(res, 200, {
      url: page.url,
      urlKey: norm.key,
      host: norm.host,
      title: page.title,
      description: page.description,
      siteName: page.siteName,
      ogImage: page.ogImage,
      faviconUrl: page.faviconUrl,
      shotUrl,
      shotSource,
      fonts: page.fonts,
      enrich,
      note: describe(enrich, shotSource, page.ok),
    });
  };
}

export default createHandler();
