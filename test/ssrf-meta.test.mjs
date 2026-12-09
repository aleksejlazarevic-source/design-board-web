import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import zlib from 'node:zlib';
import { createDevServer } from '../scripts/dev-server.mjs';
import { extractDeclaredFonts, parseMeta, pickIcons } from '../lib/meta.mjs';
import {
  assertPublicHost,
  checkSameOrigin,
  isPrivateIp,
  normalizePublicUrl,
  safeFetch,
  validatePublicUrl,
} from '../lib/ssrf.mjs';

const PRIVATE_V4 = [
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.1', '127.0.0.1', '127.8.8.8',
  '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.168.1.1',
  '198.18.0.1', '198.19.255.1', '198.51.100.10', '203.0.113.5', '224.0.0.1', '239.255.255.255',
  '240.0.0.1', '255.255.255.255',
];
const PUBLIC_V4 = ['8.8.8.8', '1.1.1.1', '100.63.0.1', '100.128.0.1', '172.15.5.5', '172.32.0.1', '192.0.1.1', '198.17.0.1', '198.20.0.1', '11.0.0.1'];

test('isPrivateIp blocks reserved IPv4 and IPv6 literals', () => {
  for (const ip of PRIVATE_V4) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of PUBLIC_V4) assert.equal(isPrivateIp(ip), false, ip);
  const privateV6 = [
    '::', '::1', '[::1]', '[::1%lo]', '::1%eth0', '  [::ffff:7f00:1]  ',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:0:127.0.0.1',
    'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', 'ff00::1',
    '64:ff9b::127.0.0.1', '64:ff9b::8.8.8.8', '64:ff9b:1::1',
    '2002:7f00:1::', '2002::', '100::', '100::1', '2001:db8::1', '::8.8.8.8',
  ];
  for (const ip of privateV6) assert.equal(isPrivateIp(ip), true, ip);
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateIp('not-an-ip'), false);
  assert.equal(isPrivateIp(''), false);
});

test('validatePublicUrl rejects private hosts and keeps signed query order', () => {
  const blocked = [
    'http://127.0.0.1/', 'http://0x7f000001/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://127.1/',
    'http://10.1.1.1/', 'http://192.168.0.5/', 'http://169.254.1.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/', 'http://[64:ff9b::127.0.0.1]/', 'http://[2002:7f00:1::]/',
    'http://[0:0:0:0:0:0:127.0.0.1]/', 'http://localhost/', 'http://localhost./', 'http://sub.localhost/',
    'http://a.b.localhost/', 'http://LOCALHOST/', 'http://Foo.LocalHost./',
    'https://user:pass@example.com/', 'https://user@example.com/', 'https://example.com:8443/',
    'ftp://example.com/', 'example.com', 'http://[::1%lo]/',
  ];
  for (const raw of blocked) assert.equal(validatePublicUrl(raw), null, raw);

  const signed = 'https://cdn.example.com/img?b=2&a=1&source=og&X-Amz-Signature=abc';
  const validated = validatePublicUrl(signed);
  assert.equal(validated.url, new URL(signed).href);
  assert.equal(validated.host, 'cdn.example.com');
  assert.match(validated.url, /b=2&a=1&source=og&X-Amz-Signature=abc/);
  assert.ok(validatePublicUrl('https://example.com:443/'));
  assert.ok(validatePublicUrl('http://example.com:80/'));
  assert.equal(validatePublicUrl('http://8.8.8.8/').host, '8.8.8.8');
  assert.ok(validatePublicUrl('https://localhost.example/'));
});

test('normalizePublicUrl strips tracking params and sorts the canonical key', () => {
  assert.equal(normalizePublicUrl('example.com/path'), null);
  const signed = 'https://cdn.example.com/img?b=2&a=1&source=og&X-Amz-Signature=abc';
  const norm = normalizePublicUrl(signed);
  assert.equal(norm.url, 'https://cdn.example.com/img?X-Amz-Signature=abc&a=1&b=2');
  assert.equal(norm.key, 'cdn.example.com/img?X-Amz-Signature=abc&a=1&b=2');
  assert.equal(norm.host, 'cdn.example.com');
  assert.equal(norm.url.includes('source='), false);

  const root = normalizePublicUrl('https://www.Example.com/?utm_source=x&fbclid=1&b=1#section');
  assert.equal(root.url, 'https://www.example.com/?b=1');
  assert.equal(root.host, 'example.com');
  assert.equal(root.key, 'example.com?b=1');

  const bare = normalizePublicUrl('https://example.com/');
  assert.equal(bare.url, 'https://example.com');
  assert.equal(bare.key, 'example.com');
  const path = normalizePublicUrl('https://WWW.example.com/A/B/?ref=1&z=9&a=2');
  assert.equal(path.url, 'https://www.example.com/A/B/?a=2&z=9');
  assert.equal(path.key, 'example.com/a/b?a=2&z=9');
});

test('assertPublicHost rejects empty and private answers', async () => {
  const pub = await assertPublicHost('example.com', {
    lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }, { address: '8.8.8.8', family: 4 }],
  });
  assert.deepEqual(pub, [{ address: '1.1.1.1', family: 4 }, { address: '8.8.8.8', family: 4 }]);

  await assertPublicHost('example.com', {
    lookupImpl: (hostname, opts, cb) => {
      assert.equal(hostname, 'example.com');
      assert.equal(opts.all, true);
      assert.equal(opts.verbatim, true);
      cb(null, [{ address: '9.9.9.9', family: 4 }]);
    },
  });

  await assert.rejects(
    () => assertPublicHost('example.com', { lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }] }),
    (err) => err.code === 'ESSRF',
  );
  await assert.rejects(
    () => assertPublicHost('example.com', { lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }] }),
    (err) => err.code === 'ESSRF',
  );
  await assert.rejects(
    () => assertPublicHost('example.com', { lookupImpl: async () => [] }),
    (err) => err.code === 'ESSRF',
  );
});

function listen(handler) {
  const server = http.createServer(handler);
  server.on('clientError', () => {});
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function testGuards(port) {
  const allow = (raw) => {
    let u;
    try { u = new URL(raw); } catch { return null; }
    if (u.hostname === 'public.test' && String(u.port) === String(port)) return { url: u.toString(), host: u.hostname };
    return validatePublicUrl(raw);
  };
  const assertHost = async (hostname) => {
    if (stripHost(hostname) === 'public.test') return [{ address: '127.0.0.1', family: 4 }];
    return assertPublicHost(hostname);
  };
  return { validateImpl: allow, assertPublicHostImpl: assertHost };
}

function stripHost(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '').split('%')[0];
}

test('safeFetch talks to a local server through pinned lookup', async () => {
  const seen = [];
  const plain = Buffer.from('plain-ok');
  const text = Buffer.from('a'.repeat(8000));
  const gzipped = zlib.gzipSync(text);
  assert.ok(gzipped.length < 400, `gzip smaller than cap, got ${gzipped.length}`);
  const brotli = zlib.brotliCompressSync(text);
  const bomb = zlib.gzipSync(Buffer.alloc(400_000, 0x61));
  assert.ok(bomb.length < 20_000);

  const server = await listen((req, res) => {
    req.on('error', () => {});
    seen.push({ url: req.url, accept: req.headers['accept-encoding'] });
    if (req.url.startsWith('/slow')) return;
    if (req.url.startsWith('/start')) {
      res.statusCode = 302;
      res.setHeader('Location', '/land?b=2&a=1&source=og&X-Amz-Signature=abc');
      res.end();
      return;
    }
    if (req.url.startsWith('/loop')) {
      res.statusCode = 302;
      res.setHeader('Location', 'http://127.0.0.1/secret');
      res.end();
      return;
    }
    if (req.url.startsWith('/gz')) {
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Content-Encoding', 'gzip');
      res.end(gzipped);
      return;
    }
    if (req.url.startsWith('/br')) {
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Content-Encoding', 'br');
      res.end(brotli);
      return;
    }
    if (req.url.startsWith('/bomb')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(bomb);
      return;
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(plain);
  });
  const { port } = server.address();
  const guards = testGuards(port);
  const base = `http://public.test:${port}`;
  try {
    const ok = await safeFetch(`${base}/hello`, { ...guards, timeoutMs: 2000 });
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 200);
    assert.equal(ok.buffer.toString(), 'plain-ok');
    assert.equal(ok.truncated, false);
    assert.match(ok.contentType, /text\/plain/);
    assert.equal(seen[0].accept, 'identity');
    assert.equal(seen[0].url, '/hello');

    seen.length = 0;
    const signed = `${base}/start?b=2&a=1&source=og&X-Amz-Signature=abc`;
    const hopped = await safeFetch(signed, { ...guards, timeoutMs: 2000 });
    assert.equal(seen[0].url, '/start?b=2&a=1&source=og&X-Amz-Signature=abc');
    assert.equal(seen[1].url, '/land?b=2&a=1&source=og&X-Amz-Signature=abc');
    assert.equal(hopped.buffer.toString(), 'plain-ok');
    assert.match(hopped.url, /\/land\?b=2&a=1&source=og&X-Amz-Signature=abc/);

    const gunzipped = await safeFetch(`${base}/gz`, { ...guards, timeoutMs: 2000 });
    assert.equal(gunzipped.buffer.equals(text), true);
    assert.equal(gunzipped.truncated, false);
    const uncompressed = await safeFetch(`${base}/br`, { ...guards, timeoutMs: 2000 });
    assert.equal(uncompressed.buffer.equals(text), true);

    await assert.rejects(
      () => safeFetch(`${base}/bomb`, { ...guards, timeoutMs: 2000, maxBytes: 50_000 }),
      (err) => err.code === 'EMAXBYTES',
    );

    const errors = [];
    const onUncaught = (err) => errors.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const truncated = await safeFetch(`${base}/gz`, {
        ...guards,
        timeoutMs: 2000,
        maxBytes: 400,
        truncateOnMaxBytes: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(truncated.truncated, true);
      assert.equal(truncated.buffer.length, 400);
      assert.equal(truncated.buffer.equals(text.subarray(0, 400)), true);
      assert.deepEqual(errors, []);
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    await assert.rejects(
      () => safeFetch(`${base}/loop`, { ...guards, timeoutMs: 2000 }),
      (err) => err.code === 'ESSRF',
    );

    await assert.rejects(
      () => safeFetch(`${base}/slow`, { ...guards, timeoutMs: 150 }),
      (err) => err.code === 'ETIMEOUT',
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('compressed wire overflow honors truncateOnMaxBytes', async () => {
  const raw = Buffer.alloc(2048);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 37 + 11) & 0xff;
  const gzip = zlib.gzipSync(raw, { level: zlib.constants.Z_NO_COMPRESSION });
  const maxBytes = 128;
  assert.ok(gzip.length > maxBytes, `wire ${gzip.length} should exceed ${maxBytes}`);

  const server = await listen((req, res) => {
    req.on('error', () => {});
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Encoding', 'gzip');
    res.end(gzip);
  });
  const { port } = server.address();
  const guards = testGuards(port);
  const base = `http://public.test:${port}/jpeg`;
  const errors = [];
  const onUncaught = (err) => errors.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    await assert.rejects(
      () => safeFetch(base, { ...guards, timeoutMs: 2000, maxBytes, truncateOnMaxBytes: false }),
      (err) => err.code === 'EMAXBYTES',
    );

    const truncated = await safeFetch(base, {
      ...guards,
      timeoutMs: 2000,
      maxBytes,
      truncateOnMaxBytes: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.buffer.length <= maxBytes);
    assert.deepEqual(errors, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('checkSameOrigin blocks headerless, null origin, and cross-site requests', () => {
  const req = (headers) => ({ headers });
  assert.equal(checkSameOrigin(req({ host: 'board.test', 'x-board': '1' }), { requireHeader: true }).ok, true);
  assert.equal(checkSameOrigin(req({ host: 'board.test', origin: 'https://board.test' }), { requireHeader: true }).ok, false);
  assert.equal(checkSameOrigin(req({ host: 'board.test' })).ok, false);
  assert.equal(checkSameOrigin(req({})).reason, 'missing-host');

  const originNull = checkSameOrigin(req({ host: 'board.test', origin: 'null', 'x-board': '1' }));
  assert.deepEqual(originNull, { ok: false, reason: 'invalid-origin' });

  const badRef = checkSameOrigin(req({ host: 'board.test', referer: '::::', 'x-board': '1' }));
  assert.equal(badRef.ok, false);
  assert.equal(badRef.reason, 'invalid-referer');

  assert.equal(checkSameOrigin(req({
    host: 'internal.local',
    'x-forwarded-host': 'Board.Test, evil.com',
    origin: 'https://board.test',
  })).ok, true);

  const cross = checkSameOrigin(req({
    host: 'board.test',
    'sec-fetch-site': 'cross-site',
    'x-board': '1',
    origin: 'https://board.test',
  }));
  assert.equal(cross.ok, false);
  assert.equal(cross.reason, 'cross-site');
  assert.equal(checkSameOrigin(req({ host: 'board.test', 'sec-fetch-site': 'same-origin' })).ok, true);
  assert.equal(checkSameOrigin(req({ host: 'board.test', referer: 'https://board.test/saved' })).ok, true);
  assert.equal(checkSameOrigin(req({ host: 'board.test', origin: 'https://evil.test', 'x-board': '1' })).ok, false);
});

test('parseMeta, pickIcons, and extractDeclaredFonts', () => {
  const html = `<!doctype html><html><head>
    <title>Hello &amp; Co</title>
    <meta name="description" content="A desc">
    <meta property="og:site_name" content="Site">
    <meta property="og:image" content="/og.png">
    <link rel="icon" href="/a.png" sizes="32x32">
    <link rel="apple-touch-icon" href="/apple.png" sizes="180x180">
    <link rel="icon" href="/b.svg">
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&amp;family=Instrument+Serif:ital@1&amp;display=swap">
    <link rel="stylesheet" href="https://fonts.bunny.net/css?family=figtree:400|inter:400">
    <style>
      @font-face { font-family: "My Face"; src: url(/x.woff2); }
      @font-face { font-family: Inter; src: url(/y.woff2); }
      @font-face { font-family: "Extra One"; }
      @font-face { font-family: "Extra Two"; }
      @font-face { font-family: "Extra Three"; }
      @font-face { font-family: "Extra Four"; }
    </style>
  </head></html>`;
  const meta = parseMeta(html, 'https://example.com/page');
  assert.equal(meta.title, 'Hello & Co');
  assert.equal(meta.description, 'A desc');
  assert.equal(meta.siteName, 'Site');
  assert.equal(meta.ogImage, 'https://example.com/og.png');
  assert.deepEqual(pickIcons(meta.icons, 'https://example.com/page'), [
    'https://example.com/apple.png',
    'https://example.com/b.svg',
    'https://example.com/a.png',
    'https://example.com/favicon.ico',
  ]);
  const fonts = extractDeclaredFonts(html);
  assert.deepEqual(fonts.map((font) => font.family), [
    'Inter', 'Instrument Serif', 'figtree', 'My Face', 'Extra One', 'Extra Two',
  ]);
  assert.equal(fonts.length, 6);
  assert.equal(fonts.filter((font) => font.family === 'Inter').length, 1);
  assert.equal(fonts[0].custom, false);
  assert.equal(fonts[0].role, 'webfont');
  assert.equal(fonts.find((font) => font.family === 'My Face').custom, true);
  assert.deepEqual(extractDeclaredFonts('<link rel="stylesheet" href="https://use.typekit.net/abc.css">'), [
    { family: 'Typekit', role: 'typekit', custom: true },
  ]);
  assert.deepEqual(extractDeclaredFonts('<link href="https://fonts.googleapis.com/css?family=Roboto:400|Open+Sans" rel="stylesheet">').map((font) => font.family), [
    'Roboto', 'Open Sans',
  ]);
});

test('dev server binds port 0 and serves static files', async () => {
  const srv = await createDevServer({
    port: 0,
    apiOverrides: {
      '/api/image': (req, res) => res.status(201).json({ q: req.query.url }),
    },
  });
  try {
    assert.ok(srv.port > 0);
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const icon = await fetch(`${srv.url}/icon.svg`);
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type') || '', /svg/);
    assert.match(await icon.text(), /<svg/);
    const font = await fetch(`${srv.url}/fonts/inter-var.woff2`);
    assert.equal(font.status, 200);
    assert.match(font.headers.get('content-type') || '', /woff2/);
    const css = await fetch(`${srv.url}/app.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') || '', /css/);

    const traversal = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: srv.port,
        path: '/%252e%252e/package.json',
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(traversal, 403);

    const missingApi = await fetch(`${srv.url}/api/does-not-exist`);
    assert.equal(missingApi.status, 404);
    const image = await fetch(`${srv.url}/api/image?url=https%3A%2F%2Fexample.com%2Fa.png`);
    assert.equal(image.status, 201);
    assert.deepEqual(await image.json(), { q: 'https://example.com/a.png' });
  } finally {
    await srv.close();
  }
});
