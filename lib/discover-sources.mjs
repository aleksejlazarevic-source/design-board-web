import { parseMeta, pickIcons } from './meta.mjs';
import { normalizePublicUrl, safeFetch, validatePublicUrl } from './ssrf.mjs';

export const BAD_DOMAIN_RE = /(^|\.)(twitter\.com|x\.com|facebook\.com|pinterest\.[a-z.]+|instagram\.com|linkedin\.com|youtube\.com|youtu\.be|google\.[a-z.]+|bsky\.app|stumbleupon\.com|disqus\.com|mobbin\.com|framer\.link|webflow\.com|try\.webflow\.com|readymag\.com|behance\.net|dribbble\.com|apple\.com|cloudflare\.com|wp\.com|wordpress\.org|gravatar\.com|mailchimp\.com|patreon\.com|paypal\.com|gumroad\.com|buymeacoffee\.com|medium\.com|tiktok\.com|threads\.net|reddit\.com|lemonsqueezy\.com|awwwards\.com|cssdesignawards\.com|csswinner\.com|onepagelove\.com|land-book\.com|lapa\.ninja|minimal\.gallery|siteinspire\.com|godly\.website)$/i;

const SOURCE_ORDER = [
  'onepagelove.com',
  'land-book.com',
  'csswinner.com',
  'minimal.gallery',
  'lapa.ninja',
  'siteinspire.com',
];

const MINIMAL_PAGES = [
  'https://minimal.gallery/websites/',
  'https://minimal.gallery/websites/page/2/',
];

function decodeEntities(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#0?38;|&#038;|&amp;/g, '&')
    .replace(/&#0?39;|&#8217;|&apos;/g, "'")
    .replace(/&quot;|&#0?34;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)));
}

function decodeText(value) {
  return decodeEntities(value).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function absUrl(value, base) {
  if (!value) return '';
  try { return new URL(decodeEntities(value).trim(), base).href; } catch { return ''; }
}

function attr(tag, name) {
  const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = String(tag || '').match(re);
  if (!match) return '';
  return decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
}

function isAbort(err) {
  const name = err?.name || '';
  const code = err?.code || '';
  return name === 'AbortError' || name === 'TimeoutError' || code === 'EABORTED' || code === 'ABORT_ERR';
}

function httpError(status, message) {
  const err = new Error(message || `HTTP ${status}`);
  err.status = status;
  return err;
}

function largestSrcset(value) {
  let best = '';
  let bestWidth = -1;
  for (const part of String(value || '').split(',')) {
    const bits = part.trim().split(/\s+/);
    const url = bits[0];
    if (!url) continue;
    const width = parseInt(String(bits[1] || '').replace(/w$/i, ''), 10);
    const score = Number.isFinite(width) ? width : 0;
    if (score >= bestWidth) {
      bestWidth = score;
      best = url;
    }
  }
  return best;
}

function looksLikeChrome(url, width, height) {
  if (/\.svg(?:$|\?)/i.test(url)) return true;
  if (/(?:favicon|sprite|pixel|1x1|tracking|badge)(?:[-_.]|$)/i.test(url)) return true;
  if (width > 0 && height > 0 && width <= 64 && height <= 64) return true;
  return false;
}

export function extractPreviewImage(html, base) {
  let best = '';
  for (const match of String(html || '').matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const width = parseInt(attr(tag, 'width') || '0', 10) || 0;
    const height = parseInt(attr(tag, 'height') || '0', 10) || 0;
    const raw = attr(tag, 'data-src')
      || attr(tag, 'data-lazy-src')
      || attr(tag, 'data-original')
      || largestSrcset(attr(tag, 'srcset') || attr(tag, 'data-srcset'))
      || attr(tag, 'src');
    if (!raw || raw.startsWith('data:')) continue;
    const url = absUrl(raw, base);
    if (!/^https?:/i.test(url)) continue;
    if (looksLikeChrome(url, width, height)) continue;
    best = url;
    break;
  }
  return best;
}

function anchors(html, base) {
  const out = [];
  for (const match of String(html || '').matchAll(/<a\b([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = absUrl(match[2], base);
    if (!href) continue;
    out.push({
      href,
      text: decodeText(match[4]),
      attrs: `${match[1]} ${match[3]}`,
      inner: match[4],
      index: match.index,
    });
  }
  return out;
}

function externalCandidates(html, base) {
  let baseHost = '';
  try { baseHost = new URL(base).hostname.replace(/^www\./, ''); } catch { return []; }
  return anchors(html, base).filter((anchor) => {
    try {
      const host = new URL(anchor.href).hostname.replace(/^www\./, '');
      return /^https?:/i.test(anchor.href) && host !== baseHost && !BAD_DOMAIN_RE.test(host);
    } catch {
      return false;
    }
  });
}

export function resolveOutbound(html, base, hint = '') {
  const candidates = externalCandidates(html, base);
  if (!candidates.length) return '';
  const wanted = String(hint || '').toLowerCase();
  const titleOf = (anchor) => (anchor.attrs.match(/title\s*=\s*"([^"]*)"/i) || [])[1] || '';
  const picked = candidates.find((anchor) => /visit|launch|view (live )?site|open site|go to site|live site|website/i.test(`${anchor.text} ${titleOf(anchor)}`))
    || candidates.find((anchor) => wanted && anchor.text.toLowerCase() === wanted)
    || candidates.find((anchor) => /site of the (day|month|year)/i.test(anchor.text))
    || candidates.find((anchor) => /[?&]ref=/.test(anchor.href))
    || null;
  return picked ? picked.href : '';
}

function minimalCards(html) {
  const source = String(html || '');
  const marks = [...source.matchAll(/<div\b[^>]*\bid=["']post-\d+["'][^>]*>/gi)];
  if (!marks.length) return null;
  return marks.map((mark, index) => source.slice(mark.index, marks[index + 1]?.index ?? source.length));
}

function pushMinimal(out, seen, { href, title, shotUrl, sourceUrl }) {
  if (!/[?&]ref=minimal\.gallery(?:&|#|$)/.test(href)) return;
  let host = '';
  try { host = new URL(href).hostname.replace(/^www\./, ''); } catch { return; }
  if (BAD_DOMAIN_RE.test(host)) return;
  if (seen.has(href)) return;
  seen.add(href);
  out.push({
    url: href,
    title: title || '',
    shotUrl: shotUrl || '',
    sourceUrl: sourceUrl || '',
    description: '',
  });
}

export function parseMinimalGallery(html, base) {
  const source = String(html || '');
  const out = [];
  const seen = new Set();
  const cards = minimalCards(source);
  if (cards) {
    for (const card of cards) {
      const link = anchors(card, base).find((anchor) => /[?&]ref=minimal\.gallery(?:&|#|$)/.test(anchor.href));
      if (!link) continue;
      const heading = card.match(/<h3\b[^>]*>\s*<a\b[^>]*>([\s\S]*?)<\/a>/i);
      const aria = card.match(/aria-label\s*=\s*["']Visit ([^"']+) website["']/i);
      const thumb = (card.match(/data-website-thumb-url\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
      pushMinimal(out, seen, {
        href: link.href,
        title: decodeText(heading?.[1] || '') || decodeText(aria?.[1] || ''),
        shotUrl: extractPreviewImage(card, base) || absUrl(thumb, base),
        sourceUrl: base,
      });
    }
    return out;
  }
  for (const anchor of anchors(source, base)) {
    const start = Math.max(0, (anchor.index || 0) - 1200);
    const windowHtml = source.slice(start, (anchor.index || 0) + 1600);
    pushMinimal(out, seen, {
      href: anchor.href,
      title: anchor.text,
      shotUrl: extractPreviewImage(anchor.inner, base) || extractPreviewImage(windowHtml, base),
      sourceUrl: base,
    });
  }
  return out;
}

function rssLink(block) {
  const text = block.match(/<link[^>]*>\s*([^<\s][^<]*)\s*<\/link>/i);
  if (text?.[1]) return decodeEntities(text[1]).trim();
  const href = block.match(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\/?>/i);
  return href?.[1] ? decodeEntities(href[1]).trim() : '';
}

function firstImg(html) {
  const tag = String(html || '').match(/<img\b[^>]*>/i);
  if (!tag) return '';
  return attr(tag[0], 'src') || attr(tag[0], 'data-src') || largestSrcset(attr(tag[0], 'srcset'));
}

export function parseRssItems(xml) {
  const out = [];
  for (const match of String(xml || '').matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const block = match[2];
    const link = rssLink(block);
    if (!link) continue;
    const title = decodeText((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')
      .replace(/^Website Inspiration:\s*/i, '');
    const descriptionHtml = decodeEntities((block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) || [])[1] || '');
    const encodedHtml = decodeEntities((block.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i) || [])[1] || '');
    const media = (block.match(/<(?:media:content|media:thumbnail|enclosure)\b[^>]*\burl\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
    out.push({
      page: link,
      title,
      description: decodeText(encodedHtml || descriptionHtml).slice(0, 300),
      image: firstImg(encodedHtml) || firstImg(descriptionHtml) || decodeEntities(media),
    });
  }
  return out;
}

function bodyText(res) {
  if (!res) return '';
  if (typeof res.text === 'string') return res.text;
  if (Buffer.isBuffer(res.buffer)) return res.buffer.toString('utf8');
  if (res.buffer instanceof Uint8Array) return Buffer.from(res.buffer).toString('utf8');
  if (typeof res.body === 'string') return res.body;
  return '';
}

async function getText(safeFetchImpl, url, { signal, timeoutMs = 7000 } = {}) {
  if (signal?.aborted) {
    const err = httpError(0, 'aborted');
    err.code = 'EABORTED';
    err.name = 'AbortError';
    throw err;
  }
  const res = await safeFetchImpl(url, {
    timeoutMs,
    maxBytes: 1_500_000,
    truncateOnMaxBytes: true,
    signal,
    headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });
  const status = Number(res?.status || 0);
  if (status === 429) throw httpError(429, 'HTTP 429');
  return {
    ok: Boolean(res?.ok) && status >= 200 && status < 300,
    status,
    url: res?.url || url,
    text: bodyText(res),
  };
}

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      active += 1;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

async function readPage(ctx, url) {
  const run = () => getText(ctx.safeFetchImpl, url, ctx).catch((err) => {
    if (isAbort(err) || err?.message === 'aborted') throw err;
    return { ok: false, status: Number(err?.status || 0), url, text: '', error: err };
  });
  return ctx.limit ? ctx.limit(run) : run();
}

function failPage(page, emptyMessage) {
  if (page?.status === 429) throw httpError(429, 'HTTP 429');
  throw httpError(page?.status || 0, emptyMessage || `HTTP ${page?.status || 'error'}`);
}

function cleanTitle(value) {
  return decodeText(value).replace(/\s+[-–|].*$/, '').slice(0, 160);
}

function toEntry(raw, source) {
  const norm = normalizePublicUrl(raw?.url);
  if (!norm || BAD_DOMAIN_RE.test(norm.host)) return null;
  const shot = raw?.shotUrl ? validatePublicUrl(raw.shotUrl) : null;
  const icon = raw?.faviconUrl ? validatePublicUrl(raw.faviconUrl) : null;
  const from = raw?.sourceUrl ? validatePublicUrl(raw.sourceUrl) : null;
  return {
    url: norm.url,
    urlKey: norm.key,
    host: norm.host,
    title: cleanTitle(raw?.title || '') || norm.host,
    description: decodeText(raw?.description || '').slice(0, 300),
    source,
    sourceUrl: from?.url || '',
    shotUrl: shot?.url || '',
    faviconUrl: icon?.url || '',
  };
}

function withFavicon(entry) {
  if (!entry || entry.faviconUrl) return entry;
  try {
    const fav = validatePublicUrl(new URL('/favicon.ico', entry.url).href);
    if (!fav) return entry;
    return { ...entry, faviconUrl: fav.url };
  } catch {
    return entry;
  }
}

function dedupeEntries(entries) {
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry?.urlKey || seen.has(entry.urlKey)) continue;
    seen.add(entry.urlKey);
    out.push(entry);
  }
  return out;
}

function interleave(names, lists, limit) {
  const out = [];
  const seen = new Set();
  for (let index = 0; out.length < limit; index += 1) {
    let any = false;
    for (const name of names) {
      const row = lists[name] || [];
      if (index >= row.length) continue;
      any = true;
      const entry = row[index];
      if (!entry || seen.has(entry.urlKey)) continue;
      seen.add(entry.urlKey);
      out.push(entry);
      if (out.length >= limit) break;
    }
    if (!any) break;
  }
  return out;
}

async function enrichEntry(ctx, entry) {
  const page = await readPage(ctx, entry.url);
  if (!page.ok) return withFavicon(entry);
  const base = page.url || entry.url;
  const meta = parseMeta(page.text, base);
  let shotUrl = entry.shotUrl;
  if (!shotUrl && meta.ogImage) {
    const shot = validatePublicUrl(meta.ogImage);
    if (shot) shotUrl = shot.url;
  }
  let faviconUrl = entry.faviconUrl;
  if (!faviconUrl || faviconUrl.endsWith('/favicon.ico')) {
    for (const icon of pickIcons(meta.icons, base)) {
      const valid = validatePublicUrl(icon);
      if (valid) {
        faviconUrl = valid.url;
        break;
      }
    }
  }
  return withFavicon({
    ...entry,
    title: entry.title && entry.title !== entry.host ? entry.title : (cleanTitle(meta.title) || entry.title),
    description: entry.description || decodeText(meta.description).slice(0, 300),
    shotUrl,
    faviconUrl: faviconUrl || '',
  });
}

async function fetchListingPosts(ctx, urls, parse) {
  const posts = [];
  for (const url of urls) {
    const page = await readPage(ctx, url);
    if (!page.ok) {
      if (!posts.length) failPage(page);
      break;
    }
    posts.push(...parse(page.text, page.url || url));
  }
  return posts;
}

async function resolveDetails(ctx, posts) {
  const limited = posts.slice(0, ctx.perSourceLimit);
  const resolved = await Promise.all(limited.map(async (post) => {
    const page = await readPage(ctx, post.page);
    if (!page.ok) return null;
    const outbound = resolveOutbound(page.text, post.page, post.title || '');
    if (!outbound) return null;
    const meta = parseMeta(page.text, page.url || post.page);
    const shotUrl = post.shotUrl || meta.ogImage || extractPreviewImage(page.text, post.page) || '';
    return {
      url: outbound,
      title: post.title || cleanTitle(meta.title),
      description: post.description || meta.description || '',
      sourceUrl: post.page,
      shotUrl,
      faviconUrl: '',
    };
  }));
  return resolved.filter(Boolean);
}

function rssPosts(xml, base) {
  return parseRssItems(xml).map((item) => ({
    page: absUrl(item.page, base),
    title: item.title,
    description: item.description,
    shotUrl: absUrl(item.image, base),
  })).filter((item) => item.page);
}

async function fetchOnePageLove(ctx) {
  const posts = await fetchListingPosts(
    ctx,
    ['https://onepagelove.com/feed', 'https://onepagelove.com/feed?paged=2'],
    (xml, base) => rssPosts(xml, base),
  );
  return resolveDetails(ctx, posts);
}

function parseLandBook(html, base) {
  const posts = [];
  const seen = new Set();
  for (const match of String(html || '').matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(match[1]); } catch { continue; }
    const elements = Array.isArray(data?.itemListElement) ? data.itemListElement : [];
    for (const element of elements) {
      const item = element?.item || element;
      const page = absUrl(item?.url || '', base);
      if (!page || seen.has(page) || !/\/websites\/\d+/i.test(page)) continue;
      seen.add(page);
      const image = typeof item.image === 'string' ? item.image : (item.image?.url || '');
      posts.push({ page, title: decodeText(item.name || ''), shotUrl: absUrl(image, base), description: '' });
    }
  }
  if (posts.length) return posts;
  for (const match of String(html || '').matchAll(/href="(\/websites\/\d+-[^"#]+)"/g)) {
    const page = absUrl(match[1], base);
    if (!page || seen.has(page)) continue;
    seen.add(page);
    posts.push({ page, title: '', shotUrl: '', description: '' });
  }
  return posts;
}

async function fetchLandBook(ctx) {
  const posts = await fetchListingPosts(ctx, ['https://land-book.com/'], parseLandBook);
  return resolveDetails(ctx, posts);
}

function parseCssWinner(html, base) {
  const posts = [];
  const seen = new Set();
  for (const match of String(html || '').matchAll(/href="(https?:\/\/(?:www\.)?csswinner\.com\/details\/[^"#]+|\/details\/[^"#]+)"/gi)) {
    const page = absUrl(match[1], base);
    if (!page || seen.has(page)) continue;
    seen.add(page);
    const windowHtml = String(html).slice(match.index, match.index + 1200);
    const alt = (windowHtml.match(/<img\b[^>]*\balt=["']([^"']+)["']/i) || [])[1] || '';
    posts.push({
      page,
      title: decodeText(alt),
      shotUrl: extractPreviewImage(windowHtml, base),
      description: '',
    });
  }
  return posts;
}

async function fetchCssWinner(ctx) {
  const posts = await fetchListingPosts(ctx, ['https://www.csswinner.com/'], parseCssWinner);
  return resolveDetails(ctx, posts);
}

async function fetchMinimal(ctx) {
  const out = [];
  for (const pageUrl of MINIMAL_PAGES) {
    const page = await readPage(ctx, pageUrl);
    if (!page.ok) {
      if (!out.length) failPage(page);
      break;
    }
    out.push(...parseMinimalGallery(page.text, page.url || pageUrl));
  }
  return out;
}

async function fetchLapa(ctx) {
  const posts = await fetchListingPosts(ctx, ['https://www.lapa.ninja/index.xml'], (xml, base) => rssPosts(xml, base));
  return resolveDetails(ctx, posts);
}

function parseSiteInspire(html, base) {
  const posts = [];
  const seen = new Set();
  for (const match of String(html || '').matchAll(/href="(\/websites\/\d+-[^"#]+)"/g)) {
    const page = absUrl(match[1], base);
    if (!page || seen.has(page)) continue;
    seen.add(page);
    posts.push({ page, title: '', shotUrl: '', description: '' });
  }
  return posts;
}

async function fetchSiteInspire(ctx) {
  const posts = await fetchListingPosts(ctx, ['https://www.siteinspire.com/websites'], parseSiteInspire);
  return resolveDetails(ctx, posts);
}

const SOURCE_FNS = {
  'onepagelove.com': fetchOnePageLove,
  'land-book.com': fetchLandBook,
  'csswinner.com': fetchCssWinner,
  'minimal.gallery': fetchMinimal,
  'lapa.ninja': fetchLapa,
  'siteinspire.com': fetchSiteInspire,
};

function hasShot(entry) {
  return Boolean(entry?.shotUrl && validatePublicUrl(entry.shotUrl));
}

export async function fetchAllDiscoverSources({
  safeFetchImpl = safeFetch,
  perSourceLimit = 12,
  targetMax = 60,
  enrichMissingImages = true,
  signal,
} = {}) {
  const ctx = {
    safeFetchImpl,
    perSourceLimit,
    targetMax,
    enrichMissingImages,
    signal,
    timeoutMs: 7000,
    limit: createLimiter(4),
  };
  const fetched = await Promise.all(SOURCE_ORDER.map(async (name) => {
    try {
      if (signal?.aborted) throw httpError(0, 'aborted');
      const raw = await SOURCE_FNS[name](ctx);
      return { name, ok: true, raw: raw || [] };
    } catch (err) {
      if (isAbort(err) || err?.message === 'aborted') throw err;
      return { name, ok: false, error: String(err?.message || err).slice(0, 120), raw: [] };
    }
  }));

  const lists = {};
  const sources = {};
  for (const row of fetched) {
    const entries = dedupeEntries((row.raw || []).map((item) => withFavicon(toEntry(item, row.name))).filter(Boolean));
    lists[row.name] = entries;
    sources[row.name] = row.ok
      ? { ok: true, found: entries.length }
      : { ok: false, found: 0, error: row.error || 'failed' };
  }

  const globally = new Set();
  for (const name of SOURCE_ORDER) {
    lists[name] = (lists[name] || []).filter((entry) => {
      if (globally.has(entry.urlKey)) return false;
      globally.add(entry.urlKey);
      return true;
    });
  }

  const ready = {};
  const pending = {};
  for (const name of SOURCE_ORDER) {
    ready[name] = [];
    pending[name] = [];
    for (const entry of lists[name]) {
      if (hasShot(entry)) ready[name].push(entry);
      else pending[name].push(entry);
    }
  }

  const items = interleave(SOURCE_ORDER, ready, targetMax);
  if (enrichMissingImages && items.length < targetMax) {
    const rest = interleave(SOURCE_ORDER, pending, targetMax - items.length);
    const enriched = await Promise.all(rest.map((entry) => enrichEntry(ctx, entry).catch((err) => {
      if (isAbort(err) || err?.message === 'aborted') throw err;
      return entry;
    })));
    for (const entry of enriched) {
      if (!hasShot(entry) || items.some((item) => item.urlKey === entry.urlKey)) continue;
      items.push(withFavicon(entry));
      if (items.length >= targetMax) break;
    }
  }

  return {
    items: items.filter(hasShot).slice(0, targetMax),
    sources,
  };
}

function sourceNameFor(pageUrl) {
  try {
    const host = new URL(pageUrl).hostname.replace(/^www\./, '');
    if (host.endsWith('onepagelove.com')) return 'onepagelove.com';
    if (host.endsWith('lapa.ninja')) return 'lapa.ninja';
    return host;
  } catch {
    return '';
  }
}

function mixPosts(primary, secondary, limit) {
  const picked = [];
  const push = (row) => {
    if (picked.length >= limit || !row?.page) return;
    picked.push(row);
  };
  for (let index = 0; index < limit; index += 1) {
    push(primary[index]);
    push(secondary[index]);
    if (picked.length >= limit) break;
  }
  if (picked.length < limit) {
    for (const row of [...primary, ...secondary]) {
      if (picked.some((item) => item.page === row.page)) continue;
      push(row);
      if (picked.length >= limit) break;
    }
  }
  return picked.slice(0, limit);
}

function raceSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('timeout'), { name: 'TimeoutError', code: 'ETIMEOUT' }));
    const onAbort = () => fail();
    if (signal?.aborted) {
      promise.then(() => {}, () => {});
      fail();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function fetchLiveDiscoverFast({
  safeFetchImpl = safeFetch,
  budgetMs = 5000,
  signal,
} = {}) {
  const timeoutSignal = AbortSignal.timeout(budgetMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const ctx = {
    safeFetchImpl,
    signal: combined,
    timeoutMs: budgetMs,
    limit: createLimiter(6),
  };

  const work = async () => {
    let rateLimited = false;
    const note = (page) => {
      if (page?.status === 429) rateLimited = true;
    };
    const [minimalPage, oplPage, lapaPage] = await Promise.all([
      readPage(ctx, 'https://minimal.gallery/websites/'),
      readPage(ctx, 'https://onepagelove.com/feed'),
      readPage(ctx, 'https://www.lapa.ninja/index.xml'),
    ]);
    note(minimalPage);
    note(oplPage);
    note(lapaPage);
    if (combined.aborted) throw combined.reason || httpError(0, 'aborted');

    const minimalBase = minimalPage.url || 'https://minimal.gallery/websites/';
    const oplPosts = oplPage.ok ? rssPosts(oplPage.text, oplPage.url || 'https://onepagelove.com/feed') : [];
    const lapaPosts = lapaPage.ok ? rssPosts(lapaPage.text, lapaPage.url || 'https://www.lapa.ninja/index.xml') : [];
    const details = await Promise.all(mixPosts(oplPosts, lapaPosts, 4).map(async (post) => {
      const page = await readPage(ctx, post.page);
      note(page);
      if (!page.ok) return null;
      const outbound = resolveOutbound(page.text, post.page, post.title || '');
      if (!outbound) return null;
      const meta = parseMeta(page.text, page.url || post.page);
      return toEntry({
        url: outbound,
        title: post.title,
        description: post.description,
        sourceUrl: post.page,
        shotUrl: post.shotUrl || meta.ogImage || extractPreviewImage(page.text, post.page) || '',
      }, sourceNameFor(post.page));
    }));

    const items = [];
    const seen = new Set();
    const push = (entry) => {
      if (!hasShot(entry) || seen.has(entry.urlKey)) return;
      seen.add(entry.urlKey);
      items.push(withFavicon(entry));
    };
    if (minimalPage.ok) {
      for (const raw of parseMinimalGallery(minimalPage.text, minimalBase)) {
        push(toEntry({ ...raw, sourceUrl: raw.sourceUrl || minimalBase }, 'minimal.gallery'));
      }
    }
    for (const entry of details) push(entry);
    if (!items.length && rateLimited) throw httpError(429, 'HTTP 429');
    return items;
  };

  return raceSignal(work(), combined);
}
