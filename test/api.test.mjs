import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import enrichDefault, { createHandler as createEnrich } from '../api/enrich.js';
import imageDefault, { createHandler as createImage } from '../api/image.js';
import { normalizePublicUrl, validatePublicUrl } from '../lib/ssrf.mjs';
import { createDevServer } from '../scripts/dev-server.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>');
const SIGNED_OG = 'https://cdn.example.com/og.png?b=2&a=1&source=og&X-Amz-Signature=abc';
const SIGNED_FAV = 'https://cdn.example.com/fav.ico?sig=keep&z=9';
const SIGNED_SHOT = 'https://shot.example.com/x.png?Policy=abc&Signature=def&Key-Pair-Id=K1';

function webpBytes() {
  const buf = Buffer.alloc(16);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(8, 4);
  buf.write('WEBP', 8, 'ascii');
  return buf;
}

function capture() {
  const headers = new Map();
  let status = 200;
  let payload;
  const res = {
    status(code) { status = code; return res; },
    setHeader(name, value) { headers.set(String(name).toLowerCase(), String(value)); return res; },
    json(data) { payload = data; return res; },
    send(buf) { payload = buf; return res; },
  };
  return { res, result: () => ({ status, headers, payload }) };
}

async function call(handler, req) {
  const box = capture();
  await handler(req, box.res);
  return box.result();
}

function enrichReq(body, headers = {}) {
  return {
    method: 'POST',
    url: '/api/enrich',
    headers: { host: 'board.test', origin: 'https://board.test', 'x-board': '1', ...headers },
    body,
  };
}

function imageReq(query, headers = {}, url) {
  return {
    method: 'GET',
    url: url || '/api/image',
    headers: { host: 'board.test', 'x-board': '1', ...headers },
    query,
  };
}

function listen(handler) {
  const server = http.createServer(handler);
  server.on('clientError', () => {});
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function localGuards(port) {
  const lookupImpl = (hostname, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const addresses = [{ address: '1.1.1.1', family: 4 }];
    if (opts?.all) cb(null, addresses);
    else cb(null, addresses[0].address, addresses[0].family);
  };
  const requestImpl = (options, callback) => {
    const next = { ...options, protocol: 'http:', hostname: '127.0.0.1', port, autoSelectFamily: false };
    delete next.servername;
    next.lookup = (hostname, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      if (opts?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
      else cb(null, '127.0.0.1', 4);
    };
    return http.request(next, callback);
  };
  return { lookupImpl, requestImpl };
}

async function withServer(onRequest, run) {
  const seen = [];
  const server = await listen((req, res) => {
    req.on('error', () => {});
    seen.push({ url: req.url, at: Date.now() });
    onRequest(req, res, seen);
  });
  const { port } = server.address();
  try {
    await run(localGuards(port), seen);
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
}

function pageHtml({ og = SIGNED_OG, icons = true, title = 'Example Title' } = {}) {
  const iconTags = icons
    ? `<link rel="icon" href="javascript:alert(1)">
       <link rel="icon" href="http://127.0.0.1/secret.ico">
       <link rel="icon" href="${SIGNED_FAV}">`
    : `<link rel="icon" href="javascript:alert(1)">
       <link rel="icon" href="data:image/svg+xml,PHN2Zy8+">
       <link rel="icon" href="http://127.0.0.1/secret.ico">
       <link rel="icon" href="http://[::1]/a.ico">
       <link rel="icon" href="http://10.1.1.1/a.ico">
       <link rel="icon" href="http://192.168.0.9/a.ico">`;
  const ogTag = og ? `<meta property="og:image" content="${og.replaceAll('&', '&amp;')}">` : '';
  return `<!doctype html><html><head>
    <title>${title}</title>
    <meta name="description" content="A description">
    <meta property="og:site_name" content="Example Site">
    ${ogTag}
    ${iconTags}
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400&amp;display=swap">
  </head><body>hello</body></html>`;
}

function shotJson(url) {
  return JSON.stringify({ status: 'success', data: { screenshot: { url, width: 1440, height: 900 } } });
}

function endHtml(res, html, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
}

function routeEnrich(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/' && url.searchParams.has('url')) {
    const target = url.searchParams.get('url') || '';
    if (target.includes('/rate') || target.includes('/no-og')) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"status":"fail"}');
      return;
    }
    if (target.includes('/fail')) {
      res.statusCode = 500;
      res.end('nope');
      return;
    }
    if (target.includes('/unsafe')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(shotJson('data:image/png;base64,aaaa'));
      return;
    }
    if (target.includes('/private-shot')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(shotJson('http://127.0.0.1/shot.png'));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(shotJson(SIGNED_SHOT));
    return;
  }
  if (url.pathname === '/big') {
    const head = Buffer.from(`<!doctype html><head><title>Big Page</title><meta name="description" content="Truncated">`);
    const gap = Buffer.alloc(200_000, 0x20);
    const og = Buffer.from(`<meta property="og:image" content="${SIGNED_OG}">`);
    const tail = Buffer.alloc(1_600_000, 0x78);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(Buffer.concat([head, gap, og, Buffer.from('</head>'), tail]));
    return;
  }
  if (url.pathname === '/rate' || url.pathname === '/private-shot') return endHtml(res, pageHtml());
  if (url.pathname === '/no-og') return endHtml(res, pageHtml({ og: '', title: 'No Image' }));
  if (url.pathname === '/unsafe') {
    return endHtml(res, pageHtml({ og: 'javascript:alert(1)', icons: false, title: 'Unsafe' }));
  }
  if (url.pathname === '/fail') return endHtml(res, 'nope', 500);
  if (url.pathname === '/slow-page') return;
  return endHtml(res, pageHtml());
}

test('default enrich and image handlers are functions', () => {
  assert.equal(typeof enrichDefault, 'function');
  assert.equal(typeof imageDefault, 'function');
  assert.equal(typeof createEnrich, 'function');
  assert.equal(typeof createImage, 'function');
});

test('POST /api/enrich returns metadata and a microlink shot in parallel', async () => {
  const raw = 'https://www.Example.com/page?utm_source=news&b=1';
  const norm = normalizePublicUrl(raw);
  let htmlAt = 0;
  let microAt = 0;
  await withServer((req, res) => {
    setTimeout(() => routeEnrich(req, res), 60);
  }, async (guards, seen) => {
    const handler = createEnrich(guards);
    const started = Date.now();
    const out = await call(handler, enrichReq({ url: raw }));
    assert.equal(out.status, 200);
    assert.equal(out.headers.get('cache-control'), 'no-store');
    assert.equal(out.payload.url, norm.url);
    assert.equal(out.payload.urlKey, norm.key);
    assert.equal(out.payload.host, norm.host);
    assert.equal(out.payload.title, 'Example Title');
    assert.equal(out.payload.description, 'A description');
    assert.equal(out.payload.siteName, 'Example Site');
    assert.equal(out.payload.ogImage, SIGNED_OG);
    assert.equal(out.payload.faviconUrl, SIGNED_FAV);
    assert.equal(out.payload.shotUrl, SIGNED_SHOT);
    assert.equal(out.payload.shotSource, 'microlink');
    assert.equal(out.payload.enrich, 'done');
    assert.equal(typeof out.payload.note, 'string');
    assert.ok(out.payload.fonts.some((font) => font.family === 'Inter' && font.role === 'webfont'));
    assert.match(out.payload.ogImage, /b=2&a=1&source=og&X-Amz-Signature=abc/);
    const htmlHit = seen.find((hit) => hit.url.startsWith('/page'));
    const microHit = seen.find((hit) => hit.url.startsWith('/?url='));
    assert.ok(htmlHit);
    assert.ok(microHit);
    assert.equal(microHit.url, `/?url=${encodeURIComponent(norm.url)}&screenshot=true&meta=false&viewport.width=1440&viewport.height=900`);
    htmlAt = htmlHit.at;
    microAt = microHit.at;
    assert.ok(Math.abs(htmlAt - microAt) < 40, `parallel delta ${Math.abs(htmlAt - microAt)}`);
    assert.ok(Date.now() - started < 2000);
  });
});

test('POST /api/enrich keeps head metadata when HTML exceeds 1.5 MB', async () => {
  await withServer(routeEnrich, async (guards) => {
    const handler = createEnrich(guards);
    const out = await call(handler, enrichReq({ url: 'https://example.com/big' }));
    assert.equal(out.status, 200);
    assert.equal(out.payload.title, 'Big Page');
    assert.equal(out.payload.description, 'Truncated');
    assert.equal(out.payload.ogImage, SIGNED_OG);
    assert.equal(out.payload.shotSource, 'microlink');
    assert.equal(out.payload.enrich, 'done');
  });
});

test('POST /api/enrich falls back to a signed og:image when Microlink returns 429', async () => {
  await withServer(routeEnrich, async (guards) => {
    const handler = createEnrich(guards);
    const out = await call(handler, enrichReq({ url: 'https://example.com/rate' }));
    assert.equal(out.status, 200);
    assert.equal(out.payload.shotSource, 'og');
    assert.equal(out.payload.shotUrl, SIGNED_OG);
    assert.equal(out.payload.ogImage, SIGNED_OG);
    assert.equal(validatePublicUrl(out.payload.shotUrl).url, SIGNED_OG);
    assert.equal(out.payload.enrich, 'done');
    assert.match(out.payload.note, /og:image/);
  });
});

test('POST /api/enrich returns partial when Microlink is 429 and the page has no og:image', async () => {
  await withServer(routeEnrich, async (guards) => {
    const handler = createEnrich(guards);
    const out = await call(handler, enrichReq({ url: 'https://example.com/no-og' }));
    assert.equal(out.status, 200);
    assert.equal(out.payload.title, 'No Image');
    assert.equal(out.payload.ogImage, '');
    assert.equal(out.payload.shotUrl, '');
    assert.equal(out.payload.shotSource, 'none');
    assert.equal(out.payload.enrich, 'partial');
  });
});

test('POST /api/enrich returns partial before the shared deadline', async () => {
  const calls = [];
  const hang = (signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ ok: false, status: 504, buffer: Buffer.from(''), url: '' }), 5000);
    const abort = () => {
      clearTimeout(timer);
      const err = new Error('aborted');
      err.name = 'AbortError';
      err.code = 'EABORTED';
      reject(err);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
  const handler = createEnrich({
    totalBudgetMs: 120,
    microlinkBase: 'https://microlink.test',
    safeFetchImpl(url, opts) {
      calls.push({ url, timeoutMs: opts.timeoutMs, signal: opts.signal, maxBytes: opts.maxBytes, truncateOnMaxBytes: opts.truncateOnMaxBytes });
      if (url.startsWith('https://microlink.test/')) return hang(opts.signal);
      return {
        ok: true,
        status: 200,
        url,
        contentType: 'text/html',
        buffer: Buffer.from('<title>Fast Page</title><meta name="description" content="Ready">'),
      };
    },
  });
  const started = Date.now();
  const out = await call(handler, enrichReq({ url: 'https://example.com/slow' }));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `elapsed ${elapsed}`);
  assert.equal(out.status, 200);
  assert.equal(out.payload.enrich, 'partial');
  assert.equal(out.payload.title, 'Fast Page');
  assert.equal(out.payload.shotSource, 'none');
  assert.equal(out.payload.shotUrl, '');
  assert.equal(out.headers.get('cache-control'), 'no-store');
  assert.equal(calls[0].timeoutMs, 120);
  assert.equal(calls[0].maxBytes, 1_500_000);
  assert.equal(calls[0].truncateOnMaxBytes, true);
  assert.equal(calls[1].timeoutMs, 120);
  assert.equal(calls[1].maxBytes, 256_000);
  assert.ok(calls[1].url.includes('screenshot=true&meta=false&viewport.width=1440&viewport.height=900'));
  assert.ok(Math.abs(calls.length) >= 2);

  const flipped = [];
  const other = createEnrich({
    totalBudgetMs: 120,
    microlinkBase: 'https://microlink.test',
    safeFetchImpl(url, opts) {
      flipped.push(url);
      if (url.startsWith('https://microlink.test/')) {
        return {
          ok: true,
          status: 200,
          url,
          contentType: 'application/json',
          buffer: Buffer.from(shotJson(SIGNED_SHOT)),
        };
      }
      return hang(opts.signal);
    },
  });
  const secondStarted = Date.now();
  const shotOnly = await call(other, enrichReq({ url: 'https://example.com/meta-slow' }));
  assert.ok(Date.now() - secondStarted < 1000);
  assert.equal(shotOnly.status, 200);
  assert.equal(shotOnly.payload.enrich, 'partial');
  assert.equal(shotOnly.payload.shotSource, 'microlink');
  assert.equal(shotOnly.payload.shotUrl, SIGNED_SHOT);
  assert.equal(shotOnly.payload.title, '');
  assert.equal(flipped.length, 2);
});

test('POST /api/enrich drops unsafe image URLs and keeps signed query params', async () => {
  await withServer(routeEnrich, async (guards) => {
    const handler = createEnrich(guards);
    const dropped = await call(handler, enrichReq({ url: 'https://example.com/unsafe' }));
    assert.equal(dropped.status, 200);
    assert.equal(dropped.payload.ogImage, '');
    assert.equal(dropped.payload.shotUrl, '');
    assert.equal(dropped.payload.shotSource, 'none');
    assert.equal(dropped.payload.enrich, 'partial');
    assert.equal(dropped.payload.faviconUrl, 'https://example.com/favicon.ico');
    const raw = JSON.stringify(dropped.payload);
    assert.equal(raw.includes('javascript:'), false);
    assert.equal(raw.includes('127.0.0.1'), false);
    assert.equal(raw.includes('10.1.1.1'), false);
    assert.equal(raw.includes('192.168.'), false);
    assert.equal(raw.includes('::1'), false);
    assert.equal(raw.includes('data:'), false);

    const kept = await call(handler, enrichReq({ url: 'https://example.com/private-shot' }));
    assert.equal(kept.payload.ogImage, SIGNED_OG);
    assert.equal(kept.payload.shotUrl, SIGNED_OG);
    assert.equal(kept.payload.shotSource, 'og');
    assert.equal(kept.payload.faviconUrl, SIGNED_FAV);
    assert.equal(kept.payload.shotUrl.includes('source=og'), true);
    assert.equal(kept.payload.faviconUrl, validatePublicUrl(SIGNED_FAV).url);
  });
});

test('POST /api/enrich rejects a failed page and a failed screenshot with 200', async () => {
  await withServer(routeEnrich, async (guards) => {
    const handler = createEnrich(guards);
    const out = await call(handler, enrichReq({ url: 'https://example.com/fail' }));
    assert.equal(out.status, 200);
    assert.equal(out.payload.enrich, 'failed');
    assert.equal(out.payload.shotSource, 'none');
    assert.equal(out.payload.shotUrl, '');
    assert.equal(out.payload.title, '');
  });
});

test('POST /api/enrich rejects missing board header, null origin, and other methods', async () => {
  let calls = 0;
  const handler = createEnrich({ safeFetchImpl() { calls += 1; throw new Error('no fetch'); } });
  const missing = await call(handler, {
    method: 'POST',
    url: '/api/enrich',
    headers: { host: 'board.test', origin: 'https://board.test' },
    body: { url: 'https://example.com' },
  });
  assert.equal(missing.status, 403);
  assert.equal(missing.payload.error, 'missing-board');

  const originNull = await call(handler, enrichReq(
    { url: 'https://example.com' },
    { origin: 'null' },
  ));
  assert.equal(originNull.status, 403);
  assert.equal(originNull.payload.error, 'invalid-origin');

  const get = await call(handler, { method: 'GET', url: '/api/enrich', headers: { host: 'board.test' } });
  assert.equal(get.status, 405);
  assert.equal(calls, 0);

  const denied = await call(enrichDefault, {
    method: 'POST',
    url: '/api/enrich',
    headers: { host: 'board.test', origin: 'null', 'x-board': '1' },
    body: { url: 'https://example.com' },
  });
  assert.equal(denied.status, 403);
});

test('POST /api/enrich rejects private and loopback URLs', async () => {
  let calls = 0;
  const handler = createEnrich({ safeFetchImpl() { calls += 1; throw new Error('no fetch'); } });
  for (const url of ['http://127.0.0.1/', 'http://10.0.0.1/a', 'http://localhost/x', 'javascript:alert(1)']) {
    const out = await call(handler, enrichReq({ url }));
    assert.equal(out.status, 400, url);
    assert.equal(out.payload.error, 'invalid url');
  }
  const missing = await call(handler, enrichReq({}));
  assert.equal(missing.status, 400);
  assert.equal(missing.payload.error, 'missing url');
  assert.equal(calls, 0);

  const viaDefault = await call(enrichDefault, enrichReq({ url: 'http://127.0.0.1/' }));
  assert.equal(viaDefault.status, 400);
});

test('POST /api/enrich reads object, string, buffer, and stream bodies', async () => {
  const seen = [];
  const handler = createEnrich({
    microlinkBase: 'https://microlink.test',
    safeFetchImpl(url) {
      seen.push(url);
      if (url.startsWith('https://microlink.test/')) {
        return { ok: true, status: 200, url, contentType: 'application/json', buffer: Buffer.from(shotJson(SIGNED_SHOT)) };
      }
      return { ok: true, status: 200, url, contentType: 'text/html', buffer: Buffer.from('<title>Body</title>') };
    },
  });
  const asString = await call(handler, enrichReq('{"url":"https://example.com/string"}'));
  assert.equal(asString.status, 200);
  assert.equal(asString.payload.title, 'Body');

  const asBuffer = await call(handler, enrichReq(Buffer.from('{"url":"https://example.com/buffer"}')));
  assert.equal(asBuffer.status, 200);

  const streamed = {
    method: 'POST',
    url: '/api/enrich',
    headers: { host: 'board.test', 'x-board': '1' },
    async *[Symbol.asyncIterator]() {
      yield '{"url":"https://example.com/stream"}';
    },
  };
  const asStream = await call(handler, streamed);
  assert.equal(asStream.status, 200);
  assert.equal(asStream.payload.urlKey, normalizePublicUrl('https://example.com/stream').key);

  const invalid = await call(handler, enrichReq('{'));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.payload.error, 'invalid json');

  const over = await call(handler, enrichReq(Buffer.alloc(16 * 1024 + 1, 0x7b)));
  assert.equal(over.status, 413);
  assert.equal(over.payload.error, 'body too large');

  const exact = await call(handler, enrichReq(Buffer.alloc(16 * 1024, 0x7b)));
  assert.equal(exact.status, 400);

  assert.ok(seen.length >= 2);
});

function imageServer(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (type, body, status = 200) => {
    res.statusCode = status;
    if (type) res.setHeader('Content-Type', type);
    res.end(body);
  };
  if (url.pathname === '/loop') {
    res.statusCode = 302;
    res.setHeader('Location', 'http://127.0.0.1/secret');
    res.end();
    return;
  }
  if (url.pathname === '/slow') return;
  if (url.pathname === '/huge') return send('image/png', Buffer.alloc(4_000_001, 0x61));
  if (url.pathname === '/icon-huge') return send('image/png', Buffer.alloc(500_000, 0x61));
  if (url.pathname === '/html') return send('image/png', Buffer.from('<!doctype html><html><body>nope</body></html>'));
  if (url.pathname === '/svg') return send('image/svg+xml', SVG);
  if (url.pathname === '/not-svg') return send('image/svg+xml', Buffer.from('<html></html>'));
  if (url.pathname === '/svg-big') {
    const body = Buffer.concat([Buffer.from('<svg>'), Buffer.alloc(200_000, 0x20), Buffer.from('</svg>')]);
    return send('image/svg+xml', body);
  }
  if (url.pathname === '/jpeg') return send('image/jpeg', JPEG);
  if (url.pathname === '/webp') return send('image/webp', webpBytes());
  if (url.pathname === '/ico') return send('image/x-icon', ICO);
  if (url.pathname === '/upstream') return send('text/plain', 'nope', 503);
  return send('image/png; charset=binary', PNG);
}

function assertImageHeaders(headers) {
  assert.equal(headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('content-security-policy'), "default-src 'none'; sandbox");
}

test('GET /api/image serves PNG, JPEG, WebP, ICO, and SVG icons', async () => {
  await withServer(imageServer, async (guards, seen) => {
    const handler = createImage(guards);
    const cases = [
      ['http://example.com/ok.png?b=2&a=1&source=og&X-Amz-Signature=abc', 'shot', 'image/png', PNG],
      ['http://example.com/jpeg', 'shot', 'image/jpeg', JPEG],
      ['http://example.com/webp', 'shot', 'image/webp', webpBytes()],
      ['http://example.com/ico', 'icon', 'image/x-icon', ICO],
      ['http://example.com/svg', 'icon', 'image/svg+xml', SVG],
    ];
    for (const [url, kind, type, bytes] of cases) {
      const out = await call(handler, imageReq({ url, kind }));
      assert.equal(out.status, 200, url);
      assert.equal(out.headers.get('content-type'), type);
      assertImageHeaders(out.headers);
      assert.equal(Buffer.isBuffer(out.payload), true);
      assert.equal(out.payload.equals(bytes), true, url);
    }
    const signedHit = seen.find((hit) => hit.url.startsWith('/ok.png'));
    assert.equal(signedHit.url, '/ok.png?b=2&a=1&source=og&X-Amz-Signature=abc');
  });
});

test('GET /api/image preserves signed query params from the request URL', async () => {
  const signed = 'https://cdn.example.com/img.png?b=2&a=1&source=og&X-Amz-Signature=abc%2Bdef&Expires=1';
  let fetched = '';
  const handler = createImage({
    safeFetchImpl(url, opts) {
      fetched = url;
      assert.equal(opts.maxBytes, 4_000_000);
      assert.equal(opts.truncateOnMaxBytes, false);
      assert.equal(opts.maxRedirects, 5);
      return { ok: true, status: 200, url, contentType: 'image/png', buffer: PNG };
    },
  });
  const out = await call(handler, {
    method: 'GET',
    url: `/api/image?url=${encodeURIComponent(signed)}&kind=shot`,
    headers: { host: 'board.test', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(out.status, 200);
  assert.equal(fetched, validatePublicUrl(signed).url);
  assert.equal(fetched, signed);
  assertImageHeaders(out.headers);
});

test('GET /api/image rejects SVG shots, oversized payloads, and disguised HTML', async () => {
  await withServer(imageServer, async (guards) => {
    const handler = createImage(guards);
    const svgShot = await call(handler, imageReq({ url: 'http://example.com/svg', kind: 'shot' }));
    assert.equal(svgShot.status, 415);
    assert.equal(typeof svgShot.payload.error, 'string');

    const notSvg = await call(handler, imageReq({ url: 'http://example.com/not-svg', kind: 'icon' }));
    assert.equal(notSvg.status, 415);

    const bigSvg = await call(handler, imageReq({ url: 'http://example.com/svg-big', kind: 'icon' }));
    assert.equal(bigSvg.status, 413);

    const huge = await call(handler, imageReq({ url: 'http://example.com/huge', kind: 'shot' }));
    assert.equal(huge.status, 413);
    assert.equal(huge.payload.error, 'too large');

    const iconHuge = await call(handler, imageReq({ url: 'http://example.com/icon-huge', kind: 'icon' }));
    assert.equal(iconHuge.status, 413);

    const html = await call(handler, imageReq({ url: 'http://example.com/html', kind: 'shot' }));
    assert.equal(html.status, 415);
    assert.equal(Buffer.isBuffer(html.payload), false);

    const upstream = await call(handler, imageReq({ url: 'http://example.com/upstream', kind: 'shot' }));
    assert.equal(upstream.status, 502);
  });

  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  const timeoutErr = new Error('timeout');
  timeoutErr.code = 'ETIMEDOUT';
  const mapped = createImage({
    safeFetchImpl(url) {
      if (url.endsWith('/abort')) throw abortErr;
      throw timeoutErr;
    },
  });
  const aborted = await call(mapped, imageReq({ url: 'https://example.com/abort' }));
  assert.equal(aborted.status, 504);
  const timed = await call(mapped, imageReq({ url: 'https://example.com/slow-map' }));
  assert.equal(timed.status, 504);
});

test('GET /api/image rejects headerless and cross-origin requests', async () => {
  let calls = 0;
  const handler = createImage({ safeFetchImpl() { calls += 1; throw new Error('no fetch'); } });
  const headerless = await call(handler, {
    method: 'GET',
    url: '/api/image?url=https%3A%2F%2Fexample.com%2Fa.png',
    headers: { host: 'board.test' },
  });
  assert.equal(headerless.status, 403);
  assert.equal(headerless.payload.error, 'missing-signal');

  const cross = await call(handler, imageReq(
    { url: 'https://example.com/a.png', kind: 'shot' },
    { origin: 'https://evil.test' },
  ));
  assert.equal(cross.status, 403);
  assert.equal(cross.payload.error, 'invalid-origin');

  const post = await call(handler, { method: 'POST', url: '/api/image', headers: { host: 'board.test', 'x-board': '1' } });
  assert.equal(post.status, 405);
  assert.equal(calls, 0);

  const viaDefault = await call(imageDefault, {
    method: 'GET',
    url: '/api/image?url=https%3A%2F%2Fexample.com%2Fa.png',
    headers: { host: 'board.test' },
  });
  assert.equal(viaDefault.status, 403);
});

test('GET /api/image rejects loopback URLs and redirects to loopback', async () => {
  let calls = 0;
  const blocked = createImage({ safeFetchImpl() { calls += 1; throw new Error('no fetch'); } });
  for (const url of ['http://127.0.0.1/secret.png', 'http://169.254.169.254/x', 'http://[::1]/x.png']) {
    const out = await call(blocked, imageReq({ url, kind: 'shot' }));
    assert.equal(out.status, 400, url);
    assert.equal(out.payload.error, 'invalid url');
  }
  assert.equal(calls, 0);

  const viaDefault = await call(imageDefault, imageReq({ url: 'http://127.0.0.1/', kind: 'shot' }));
  assert.equal(viaDefault.status, 400);

  await withServer(imageServer, async (guards) => {
    const handler = createImage({ ...guards, timeoutMs: 200 });
    const redirected = await call(handler, imageReq({ url: 'http://example.com/loop', kind: 'shot' }));
    assert.equal(redirected.status, 400);
    assert.equal(redirected.payload.error, 'invalid url');

    const started = Date.now();
    const slow = await call(handler, imageReq({ url: 'http://example.com/slow', kind: 'shot' }));
    assert.equal(slow.status, 504);
    assert.ok(Date.now() - started < 1000);
  });
});

test('dev server dispatches enrich and image without leaving the machine', async () => {
  const enrich = createEnrich({
    microlinkBase: 'https://microlink.test',
    safeFetchImpl(url) {
      if (url.startsWith('https://microlink.test/')) {
        return { ok: true, status: 200, url, contentType: 'application/json', buffer: Buffer.from(shotJson(SIGNED_SHOT)) };
      }
      return { ok: true, status: 200, url, contentType: 'text/html', buffer: Buffer.from(pageHtml()) };
    },
  });
  const image = createImage({
    safeFetchImpl(url) {
      assert.equal(url, SIGNED_OG);
      return { ok: true, status: 200, url, contentType: 'image/png', buffer: PNG };
    },
  });
  const server = await createDevServer({
    apiOverrides: { '/api/enrich': enrich, '/api/image': image },
  });
  try {
    const posted = await fetch(`${server.url}/api/enrich`, {
      method: 'POST',
      headers: { host: new URL(server.url).host, 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ url: 'https://example.com/page' }),
    });
    assert.equal(posted.status, 200);
    const body = await posted.json();
    assert.equal(body.enrich, 'done');
    assert.equal(body.shotSource, 'microlink');
    assert.equal(body.shotUrl, SIGNED_SHOT);
    assert.equal(posted.headers.get('cache-control'), 'no-store');

    const shot = await fetch(`${server.url}/api/image?url=${encodeURIComponent(SIGNED_OG)}&kind=shot`, {
      headers: { 'x-board': '1' },
    });
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get('content-type'), 'image/png');
    assert.equal(shot.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(shot.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(shot.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    const bytes = Buffer.from(await shot.arrayBuffer());
    assert.equal(bytes.equals(PNG), true);

    const open = await fetch(`${server.url}/api/image?url=${encodeURIComponent(SIGNED_OG)}`);
    assert.equal(open.status, 403);
    const forbidden = await open.json();
    assert.equal(typeof forbidden.error, 'string');

    const cross = await fetch(`${server.url}/api/image?url=${encodeURIComponent(SIGNED_OG)}`, {
      headers: { origin: 'https://evil.test', 'x-board': '1' },
    });
    assert.equal(cross.status, 403);
  } finally {
    await server.close();
  }
});
