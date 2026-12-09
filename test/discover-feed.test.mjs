import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import handler, { createHandler } from '../api/discover.js';
import { buildDiscoverFeed } from '../scripts/build-discover-feed.mjs';
import {
  BAD_DOMAIN_RE,
  extractPreviewImage,
  fetchAllDiscoverSources,
  fetchLiveDiscoverFast,
  parseMinimalGallery,
  parseRssItems,
  resolveOutbound,
} from '../lib/discover-sources.mjs';
import { normalizePublicUrl, validatePublicUrl } from '../lib/ssrf.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const SIGNED = 'https://cdn.example.com/shot.jpg?X-Amz-Signature=abc123&X-Amz-Credential=AKIA%2Ftest&Expires=1893456000';

globalThis.fetch = async () => {
  throw new Error('unexpected live fetch');
};

function bufferResponse(body, url, status = 200) {
  return { ok: status >= 200 && status < 300, status, url, buffer: Buffer.from(body || '') };
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

function entry(host, extra = {}) {
  const norm = normalizePublicUrl(`https://${host}/`);
  return {
    url: norm.url,
    urlKey: norm.key,
    host: norm.host,
    title: extra.title || host,
    description: extra.description || '',
    source: extra.source || 'minimal.gallery',
    sourceUrl: extra.sourceUrl || 'https://minimal.gallery/websites/',
    shotUrl: extra.shotUrl || `https://cdn.example.com/${host}.jpg?token=keep`,
    faviconUrl: extra.faviconUrl || `https://${host}/favicon.ico`,
  };
}

test('parsers extract previews, RSS items, outbound links, and skip bad domains', () => {
  assert.equal(BAD_DOMAIN_RE.test('twitter.com'), true);
  assert.equal(BAD_DOMAIN_RE.test('mobile.twitter.com'), true);
  assert.equal(BAD_DOMAIN_RE.test('minimal.gallery'), true);
  assert.equal(BAD_DOMAIN_RE.test('cdn.example.com'), false);
  assert.equal(BAD_DOMAIN_RE.test('studio.example'), false);

  const srcset = extractPreviewImage(
    '<img srcset="https://cdn.example.com/small.jpg 400w, https://cdn.example.com/large.jpg 1200w">',
    'https://minimal.gallery/websites/',
  );
  assert.equal(srcset, 'https://cdn.example.com/large.jpg');

  const lazy = extractPreviewImage(
    '<img src="data:image/gif;base64,aaaa" data-src="/shots/real.jpg" width="900" height="500">',
    'https://gallery.example/list/',
  );
  assert.equal(lazy, 'https://gallery.example/shots/real.jpg');
  assert.equal(extractPreviewImage('<img src="https://cdn.example.com/favicon.ico" width="16" height="16">', 'https://gallery.example/'), '');

  const simple = parseMinimalGallery(`
    <a href="https://keep.example/work?ref=minimal.gallery&amp;utm_source=x">
      <img src="${SIGNED.replace(/&/g, '&amp;')}" alt="Keep">
      Keep Studio
    </a>
    <a href="https://twitter.com/nope?ref=minimal.gallery">Nope</a>
  `, 'https://minimal.gallery/websites/');
  assert.equal(simple.length, 1);
  assert.equal(simple[0].url, 'https://keep.example/work?ref=minimal.gallery&utm_source=x');
  assert.equal(simple[0].shotUrl, SIGNED);
  assert.equal(validatePublicUrl(simple[0].shotUrl).url, SIGNED);

  const rss = parseRssItems(`
    <item>
      <title><![CDATA[Website Inspiration: REBAR]]></title>
      <link>https://onepagelove.com/rebar</link>
      <description>&lt;p&gt;A calm studio.&lt;/p&gt;&lt;img src=&#34;https://cdn.example.com/rebar.jpg?sig=1&amp;exp=2&#34;&gt;</description>
    </item>
  `);
  assert.equal(rss.length, 1);
  assert.equal(rss[0].title, 'REBAR');
  assert.equal(rss[0].page, 'https://onepagelove.com/rebar');
  assert.equal(rss[0].image, 'https://cdn.example.com/rebar.jpg?sig=1&exp=2');
  assert.match(rss[0].description, /calm studio/);

  const html = `
    <a href="https://twitter.com/brand" title="Visit website">Visit</a>
    <a href="https://other.example/about?ref=1">Notes</a>
    <a href="https://studio.example/home" title="Visit website">Open</a>
  `;
  assert.equal(resolveOutbound(html, 'https://onepagelove.com/rebar', 'REBAR'), 'https://studio.example/home');
  assert.equal(resolveOutbound('<a href="https://alpha.example/">Alpha</a><a href="https://beta.example/?ref=1">Beta</a>', 'https://lapa.ninja/post/a/', 'Alpha'), 'https://alpha.example/');
  assert.equal(resolveOutbound('<a href="https://day.example/">Site of the Day</a>', 'https://www.csswinner.com/details/x/1'), 'https://day.example/');
  assert.equal(resolveOutbound('<a href="https://plain.example/">Hello</a>', 'https://land-book.com/websites/1'), '');
  assert.equal(resolveOutbound('<a href="https://twitter.com/only">Visit website</a>', 'https://onepagelove.com/x'), '');
});

test('fetchAll interleaves sources, drops bad domains, dedupes urlKeys, and keeps signed shot URLs', async () => {
  const minimal = `
    <div id="post-1" class="post website">
      <img srcset="https://cdn.example.com/small.jpg 400w, ${SIGNED.replace(/&/g, '&amp;')} 900w">
      <a href="https://www.Studio.example/Path/?utm_source=news&amp;ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/studio/">Studio Example</a></h3>
    </div>
    <div id="post-2" class="post website">
      <img src="https://cdn.example.com/nope.jpg">
      <a href="https://twitter.com/nope?ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/nope/">Nope</a></h3>
    </div>
    <div id="post-3" class="post website">
      <img src="https://cdn.example.com/fresh.jpg">
      <a href="https://fresh.example/?ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/fresh/">Fresh</a></h3>
    </div>
    <div id="post-4" class="post website">
      <img src="https://cdn.example.com/dup.jpg">
      <a href="https://studio.example/path?ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/studio-2/">Studio duplicate</a></h3>
    </div>
  `;
  const opl = `
    <item>
      <title>Website Inspiration: Alpha</title>
      <link>https://onepagelove.com/alpha</link>
      <content:encoded><![CDATA[<img src="https://cdn.example.com/alpha.jpg">]]></content:encoded>
    </item>
  `;
  const calls = [];
  const safeFetchImpl = async (url) => {
    calls.push(String(url));
    const parsed = new URL(url);
    if (parsed.hostname === 'minimal.gallery' && parsed.pathname === '/websites/') return bufferResponse(minimal, url);
    if (parsed.hostname === 'onepagelove.com' && parsed.pathname === '/feed' && !parsed.search) return bufferResponse(opl, url);
    if (parsed.hostname === 'onepagelove.com' && parsed.pathname === '/alpha') {
      return bufferResponse('<a href="https://alpha.example/work" title="Visit website">Visit Website</a>', url);
    }
    return bufferResponse('', url, 404);
  };

  const { items, sources } = await fetchAllDiscoverSources({
    safeFetchImpl,
    perSourceLimit: 4,
    targetMax: 10,
    enrichMissingImages: false,
  });
  assert.equal(sources['minimal.gallery'].ok, true);
  assert.equal(sources['onepagelove.com'].ok, true);
  assert.equal(sources['land-book.com'].ok, false);
  assert.match(sources['land-book.com'].error, /HTTP 404/);
  assert.deepEqual(items.map((item) => item.urlKey), ['alpha.example/work', 'studio.example/path', 'fresh.example']);
  assert.equal(items[0].source, 'onepagelove.com');
  assert.equal(items[1].source, 'minimal.gallery');
  const studio = items.find((item) => item.urlKey === 'studio.example/path');
  assert.equal(studio.shotUrl, SIGNED);
  assert.equal(validatePublicUrl(studio.shotUrl).url, SIGNED);
  assert.equal(studio.url, normalizePublicUrl('https://www.Studio.example/Path/?utm_source=news&ref=minimal.gallery').url);
  assert.equal(items.filter((item) => item.urlKey === 'studio.example/path').length, 1);
  assert.equal(items.some((item) => BAD_DOMAIN_RE.test(item.host)), false);
  assert.equal(calls.some((url) => url.includes('twitter.com')), false);
});

test('fetchAll fills a missing shot from og:image without rewriting signed query params', async () => {
  const minimal = `
    <div id="post-9" class="post website">
      <a href="https://gamma.example/work?ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/gamma/">Gamma</a></h3>
    </div>
  `;
  const safeFetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'minimal.gallery' && parsed.pathname === '/websites/') return bufferResponse(minimal, url);
    if (parsed.hostname === 'gamma.example') {
      return bufferResponse(`
        <meta property="og:image" content="${SIGNED.replace(/&/g, '&amp;')}">
        <link rel="icon" href="/icon.png" sizes="128x128">
        <title>Gamma Studio</title>
      `, url);
    }
    return bufferResponse('', url, 404);
  };
  const { items } = await fetchAllDiscoverSources({
    safeFetchImpl,
    perSourceLimit: 2,
    targetMax: 5,
    enrichMissingImages: true,
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].urlKey, 'gamma.example/work');
  assert.equal(items[0].shotUrl, SIGNED);
  assert.equal(items[0].faviconUrl, 'https://gamma.example/icon.png');
  assert.equal(items[0].title, 'Gamma');
});

test('buildDiscoverFeed holds a non-empty feed when the scrape is short or throws 429', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'discover-hold-'));
  const outputPath = path.join(dir, 'discover-feed.json');
  const existing = {
    updatedAt: '2020-01-01T00:00:00.000Z',
    items: Array.from({ length: 12 }, (_, index) => entry(`held-${index}.example`)),
  };
  writeFileSync(outputPath, JSON.stringify(existing));
  const before = readFileSync(outputPath, 'utf8');

  const short = await buildDiscoverFeed({
    outputPath,
    fetchAllImpl: async () => ({ items: [entry('only.example')] }),
  });
  assert.deepEqual(short, { updated: false, held: true, count: 12 });
  assert.equal(readFileSync(outputPath, 'utf8'), before);

  const thrown = await buildDiscoverFeed({
    outputPath,
    fetchAllImpl: async () => {
      const err = new Error('HTTP 429');
      err.status = 429;
      throw err;
    },
  });
  assert.equal(thrown.held, true);
  assert.equal(thrown.updated, false);
  assert.equal(thrown.count, 12);
  assert.equal(readFileSync(outputPath, 'utf8'), before);
});

test('buildDiscoverFeed does not bump updatedAt or rewrite the file when items are unchanged', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'discover-noop-'));
  const outputPath = path.join(dir, 'discover-feed.json');
  const item = entry('same.example', { title: 'Same', description: 'Quiet' });
  const existing = { updatedAt: '2020-01-01T00:00:00.000Z', items: [{ title: item.title, url: item.url, shotUrl: item.shotUrl, host: item.host, urlKey: item.urlKey, description: item.description, source: item.source, sourceUrl: item.sourceUrl, faviconUrl: item.faviconUrl }] };
  writeFileSync(outputPath, `${JSON.stringify(existing, null, 2)}\n`);
  const before = readFileSync(outputPath, 'utf8');
  const result = await buildDiscoverFeed({
    outputPath,
    minItems: 1,
    nowIso: '2026-05-05T00:00:00.000Z',
    fetchAllImpl: async () => ({ items: [{ ...item, note: 'ignored' }] }),
  });
  assert.deepEqual(result, { updated: false, held: false, count: 1 });
  assert.equal(readFileSync(outputPath, 'utf8'), before);
  assert.match(before, /2020-01-01T00:00:00.000Z/);
});

test('buildDiscoverFeed writes a new timestamp only when items change', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'discover-write-'));
  const outputPath = path.join(dir, 'discover-feed.json');
  writeFileSync(outputPath, JSON.stringify({ updatedAt: '2020-01-01T00:00:00.000Z', items: [entry('old.example')] }));
  const result = await buildDiscoverFeed({
    outputPath,
    minItems: 1,
    nowIso: '2026-05-05T00:00:00.000Z',
    fetchAllImpl: async () => ({ items: [entry('new.example', { title: 'New' })] }),
  });
  assert.deepEqual(result, { updated: true, held: false, count: 1 });
  const written = JSON.parse(readFileSync(outputPath, 'utf8'));
  assert.equal(written.updatedAt, '2026-05-05T00:00:00.000Z');
  assert.equal(written.items[0].urlKey, 'new.example');
  assert.equal(written.items[0].shotUrl, validatePublicUrl(written.items[0].shotUrl).url);
});

test('GET /api/discover reads the bundled feed and merges a live refresh through safeFetch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'discover-api-'));
  const feedPath = path.join(dir, 'discover-feed.json');
  const stored = entry('already.example', { title: 'Already' });
  writeFileSync(feedPath, JSON.stringify({ updatedAt: '2024-04-04T00:00:00.000Z', items: [stored] }));
  const minimal = `
    <div id="post-1" class="post website">
      <img src="https://cdn.example.com/already.jpg">
      <a href="https://www.already.example/?ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/already/">Already</a></h3>
    </div>
    <div id="post-2" class="post website">
      <img src="${SIGNED.replace(/&/g, '&amp;')}">
      <a href="https://fresh.example/path?ref=minimal.gallery" title="Visit website">Visit</a>
      <h3><a href="https://minimal.gallery/fresh/">Fresh</a></h3>
    </div>
  `;
  const opl = '<item><title>Third</title><link>https://onepagelove.com/third</link><description><![CDATA[<img src="https://cdn.example.com/third.jpg">]]></description></item>';
  const seen = [];
  const safeFetchImpl = async (url, opts) => {
    assert.ok(opts.signal, 'live fetch must receive the abort signal');
    seen.push(String(url));
    const parsed = new URL(url);
    if (parsed.hostname === 'minimal.gallery') return bufferResponse(minimal, url);
    if (parsed.hostname === 'onepagelove.com' && parsed.pathname === '/feed') return bufferResponse(opl, url);
    if (parsed.hostname === 'onepagelove.com' && parsed.pathname === '/third') {
      return bufferResponse('<a href="https://third.example/" title="Visit website">Visit Website</a>', url);
    }
    if (parsed.hostname === 'www.lapa.ninja') return bufferResponse('<rss></rss>', url);
    return bufferResponse('', url, 404);
  };
  const liveHandler = createHandler({ feedPath, safeFetchImpl, liveRefreshImpl: fetchLiveDiscoverFast, refreshBudgetMs: 2000 });

  const base = mockRes();
  await liveHandler({ method: 'GET', url: '/api/discover', query: {} }, base);
  assert.equal(base.statusCode, 200);
  assert.equal(base.headers['Cache-Control'], 'public, s-maxage=300, max-age=60');
  assert.equal(base.body.source, 'feed');
  assert.equal(base.body.updatedAt, '2024-04-04T00:00:00.000Z');
  assert.deepEqual(base.body.items.map((item) => item.urlKey), ['already.example']);

  const refreshed = mockRes();
  await liveHandler({ method: 'GET', url: '/api/discover?refresh=1', query: { refresh: '1' } }, refreshed);
  assert.equal(refreshed.statusCode, 200);
  assert.equal(refreshed.body.source, 'live+feed');
  assert.equal(refreshed.body.updatedAt, '2024-04-04T00:00:00.000Z');
  assert.deepEqual(refreshed.body.items.map((item) => item.urlKey), ['fresh.example/path', 'third.example', 'already.example']);
  assert.equal(refreshed.body.items[0].shotUrl, SIGNED);
  assert.equal(seen.filter((url) => url.startsWith('https://minimal.gallery/websites')).length >= 1, true);
  assert.equal(seen.some((url) => url.includes('/third')), true);

  const fromUrl = mockRes();
  await liveHandler({ method: 'GET', url: '/api/discover?refresh=1&x=1' }, fromUrl);
  assert.equal(fromUrl.body.source, 'live+feed');
  assert.equal(fromUrl.body.items[0].urlKey, 'fresh.example/path');

  const denied = mockRes();
  await liveHandler({ method: 'POST', url: '/api/discover', query: {} }, denied);
  assert.equal(denied.statusCode, 405);
});

test('GET /api/discover?refresh=1 falls back to the bundled feed on 429 and timeout', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'discover-fallback-'));
  const feedPath = path.join(dir, 'discover-feed.json');
  const stored = entry('stored.example', { title: 'Stored' });
  writeFileSync(feedPath, JSON.stringify({ updatedAt: '2024-04-04T00:00:00.000Z', items: [stored] }));

  const limited = createHandler({
    feedPath,
    safeFetchImpl: async (url) => bufferResponse('nope', url, 429),
    liveRefreshImpl: fetchLiveDiscoverFast,
    refreshBudgetMs: 1000,
  });
  const denied = mockRes();
  await limited({ method: 'GET', url: '/api/discover?refresh=1', query: { refresh: '1' } }, denied);
  assert.equal(denied.statusCode, 200);
  assert.equal(denied.body.source, 'feed');
  assert.deepEqual(denied.body.items, [stored]);
  assert.equal(denied.headers['Cache-Control'], 'public, s-maxage=300, max-age=60');

  const slow = createHandler({
    feedPath,
    refreshBudgetMs: 40,
    liveRefreshImpl: ({ signal }) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('hung')), 5000);
      const stop = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
    }),
  });
  const timed = mockRes();
  await slow({ method: 'GET', url: '/api/discover?refresh=1', query: { refresh: '1' } }, timed);
  assert.equal(timed.body.source, 'feed');
  assert.deepEqual(timed.body.items, [stored]);
});

test('bundled discover feed and refresh workflow match the contract', () => {
  const feed = JSON.parse(readFileSync(path.join(root, 'public/discover-feed.json'), 'utf8'));
  assert.equal(typeof feed.updatedAt, 'string');
  assert.ok(feed.updatedAt);
  assert.ok(feed.items.length >= 20);
  const keys = new Set();
  for (const item of feed.items) {
    assert.ok(validatePublicUrl(item.url));
    assert.equal(normalizePublicUrl(item.url)?.url, item.url);
    assert.equal(validatePublicUrl(item.shotUrl)?.url, item.shotUrl);
    assert.equal(normalizePublicUrl(item.url)?.key, item.urlKey);
    assert.equal(normalizePublicUrl(item.url)?.host, item.host);
    assert.equal(BAD_DOMAIN_RE.test(item.host), false);
    assert.ok(item.title);
    assert.ok(item.source);
    if (item.faviconUrl) assert.ok(validatePublicUrl(item.faviconUrl));
    if (item.sourceUrl) assert.ok(validatePublicUrl(item.sourceUrl));
    assert.equal(/placeholder\.com|picsum\.photos|dummyimage\.com|via\.placeholder|example\.com/.test(`${item.url} ${item.shotUrl}`), false);
    assert.equal(keys.has(item.urlKey), false);
    keys.add(item.urlKey);
  }

  const workflow = readFileSync(path.join(root, '.github/workflows/refresh-discover.yml'), 'utf8');
  for (const bit of [
    'permissions:',
    'contents: write',
    'schedule:',
    'workflow_dispatch:',
    'build-discover-feed.mjs',
    'git diff --quiet',
    "cron: '17 6 * * *'",
    'actions/checkout@v4',
    'actions/setup-node@v4',
    "node-version: '22'",
  ]) {
    assert.equal(workflow.includes(bit), true, bit);
  }

  const base = mockRes();
  return handler({ method: 'GET', url: '/api/discover', query: {} }, base).then(() => {
    assert.equal(base.statusCode, 200);
    assert.equal(base.body.source, 'feed');
    assert.ok(base.body.items.length >= 20);
    assert.equal(base.headers['Cache-Control'], 'public, s-maxage=300, max-age=60');
  });
});
