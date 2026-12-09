import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import zlib from 'node:zlib';
import { createDevServer } from '../scripts/dev-server.mjs';
import { launchCdp } from './cdp.mjs';

const PASTE_URL = 'https://acme-design.example';
const PASTE_HOST = 'acme-design.example';
const GEMINI_KEY = 'dbweb-dummy-gemini-key';
const FEED_PATH = fileURLToPath(new URL('../public/discover-feed.json', import.meta.url));

const PAGE_HOOK = `(() => {
  if (window.__dbHook) return;
  window.__dbHook = true;
  window.__downloads = [];
  window.__unhandled = [];
  window.__gemini = '';
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = String(input && input.url ? input.url : input);
    if (url.includes('generativelanguage.googleapis.com')) {
      window.__gemini = url;
      return Promise.resolve(new Response(JSON.stringify({ error: { code: 429, message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }));
    }
    return origFetch.call(this, input, init);
  };
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const text = reason && (reason.stack || reason.message) ? String(reason.stack || reason.message) : String(reason);
    window.__unhandled.push(text);
  });
  const orig = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    try {
      const href = String(this.href || '');
      const name = String(this.download || '');
      if (name && href.startsWith('blob:')) {
        const job = fetch(href).then((res) => res.arrayBuffer()).then((buf) => {
          const bytes = new Uint8Array(buf);
          let binary = '';
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          return { name, base64: btoa(binary) };
        });
        window.__downloads.push(job);
      }
    } catch (err) {
      window.__unhandled.push('download hook: ' + (err && err.message));
    }
    return orig.apply(this, arguments);
  };
})();`;

function hashString(value) {
  let h = 2166136261;
  const text = String(value);
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs(hp % 2 - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const name = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([name, data])) >>> 0);
  return Buffer.concat([length, name, data, crc]);
}

function encodePng(width, height, paint) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const i = row + 1 + x * 3;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function shotPng(key) {
  const hue = hashString(key) % 360;
  const fg = hslToRgb(hue, 0.78, 0.42);
  const accent = hslToRgb(hue + 150, 0.7, 0.48);
  const bg = [244, 239, 230];
  return encodePng(640, 400, (x, y) => {
    if (x >= 36 && x < 210 && y >= 28 && y < 160) {
      if (x >= 78 && x < 168 && y >= 58 && y < 128) return fg;
      return [255, 255, 255];
    }
    if (y >= 230 && y < 300 && x >= 36 && x < 460) return accent;
    return bg;
  });
}

function iconPng(key) {
  const hue = hashString(key) % 360;
  const color = hslToRgb(hue, 0.6, 0.45);
  return encodePng(32, 32, () => color);
}

function sendPng(res, bytes) {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(bytes);
}

function mockEnrich(req, res) {
  const raw = req.body && typeof req.body.url === 'string' ? req.body.url : PASTE_URL;
  let host = PASTE_HOST;
  try { host = new URL(raw).hostname.replace(/^www\./, ''); } catch { /* keep the fixture host */ }
  const shotUrl = `https://shots.example/${encodeURIComponent(host)}.png`;
  res.status(200).json({
    url: raw,
    urlKey: host,
    host,
    title: host === PASTE_HOST ? 'Acme Design' : host,
    description: 'Deterministic local fixture.',
    siteName: 'Acme',
    ogImage: shotUrl,
    faviconUrl: `https://shots.example/${encodeURIComponent(host)}-favicon.png`,
    shotUrl,
    shotSource: 'microlink',
    fonts: [
      { family: 'Fraunces', role: 'heading', custom: true },
      { family: 'Inter', role: 'body', custom: true },
    ],
    enrich: 'done',
    note: '',
  });
}

function mockImage(req, res) {
  const target = String(req.query?.url || 'shot');
  const kind = String(req.query?.kind || '') === 'icon' ? 'icon' : 'shot';
  sendPng(res, kind === 'icon' ? iconPng(target) : shotPng(target));
}

function mockDiscover(_req, res) {
  const feed = JSON.parse(readFileSync(FEED_PATH, 'utf8'));
  res.setHeader('Cache-Control', 'public, s-maxage=300, max-age=60');
  res.status(200).json({
    items: Array.isArray(feed.items) ? feed.items : [],
    updatedAt: typeof feed.updatedAt === 'string' ? feed.updatedAt : '',
    source: 'feed',
  });
}

function cdpText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString();
  return String(data ?? '');
}

function isLocal(url, origin) {
  return url.startsWith(origin) || url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('about:') || url.startsWith('devtools:');
}

function fulfill(cdp, requestId, status, headers, body) {
  const responseHeaders = Object.entries(headers).map(([name, value]) => ({ name, value }));
  const params = { requestId, responseCode: status, responseHeaders };
  if (body != null) params.body = Buffer.from(body).toString('base64');
  return cdp.send('Fetch.fulfillRequest', params);
}

function armOffline(cdp, origin, external) {
  cdp.ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(cdpText(ev.data)); } catch { return; }
    if (msg.method !== 'Fetch.requestPaused') return;
    const requestId = msg.params.requestId;
    const request = msg.params.request || {};
    const url = request.url || '';
    if (isLocal(url, origin)) {
      cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }
    external.push(url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-goog-api-key, accept',
    };
    const status = 200;
    const headers = { ...cors, 'Content-Type': 'application/json' };
    const body = '{}';
    fulfill(cdp, requestId, status, headers, body).catch(() => {
      cdp.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
    });
  });
}

async function prepare(cdp, origin, external) {
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HOOK });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  armOffline(cdp, origin, external);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await cdp.evalJs(expression);
      if (value) return value;
      last = value;
    } catch (err) {
      last = err.message;
    }
    await sleep(80);
  }
  throw new Error(`timeout: ${label || expression.slice(0, 180)}${last != null ? ` (${last})` : ''}`);
}

async function rect(cdp, selector) {
  const box = await cdp.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`);
  assert.ok(box && box.w > 2 && box.h > 2, `${selector} is not visible`);
  return box;
}

async function drag(cdp, x1, y1, x2, y2) {
  const move = (type, x, y, buttons) => cdp.send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons, clickCount: 1,
  });
  await move('mousePressed', x1, y1, 1);
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    await move('mouseMoved', x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps, 1);
  }
  await move('mouseReleased', x2, y2, 0);
}

let pageToken = 0;
async function open(cdp, url) {
  pageToken += 1;
  const token = `p${pageToken}`;
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__pageToken = ${JSON.stringify(token)};`,
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  const nav = await cdp.send('Page.navigate', { url });
  if (nav.errorText) throw new Error(nav.errorText);
  await until(cdp, `window.__pageToken === ${JSON.stringify(token)} && document.readyState === 'complete'`, 20000, 'load');
}

async function reload(cdp) {
  pageToken += 1;
  const token = `p${pageToken}`;
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__pageToken = ${JSON.stringify(token)};`,
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.reload', { ignoreCache: true });
  await until(cdp, `window.__pageToken === ${JSON.stringify(token)} && document.readyState === 'complete'`, 20000, 'reload');
}

async function pressKey(cdp, key, code, vk) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

function readStoredZip(base64) {
  const bytes = Buffer.from(base64, 'base64');
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (bytes.readUInt32LE(offset) !== 0x04034b50) break;
    const method = bytes.readUInt16LE(offset + 8);
    const size = bytes.readUInt32LE(offset + 18);
    const nameLen = bytes.readUInt16LE(offset + 26);
    const extraLen = bytes.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLen + extraLen;
    const name = bytes.slice(offset + 30, offset + 30 + nameLen).toString('utf8');
    assert.equal(method, 0, `zip entry ${name} is compressed`);
    files.set(name, bytes.slice(start, start + size));
    offset = start + size;
  }
  assert.ok(files.size > 0, 'zip has no entries');
  return files;
}

function lineCount(text) {
  const parts = String(text).split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

const READ_ACME = `(async () => {
  const items = await new Promise((resolve, reject) => {
    const open = indexedDB.open('design-board-web-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const req = db.transaction('items').objectStore('items').getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => { const rows = req.result; db.close(); resolve(rows); };
    };
  });
  const item = items.find((row) => row && row.host === ${JSON.stringify(PASTE_HOST)} && row.state === 'saved');
  if (!item || item.enrich !== 'done' || !item.shotBlobKey) return null;
  return { enrich: item.enrich, palette: (item.palette || []).length };
})()`;

test('visitor flows across two isolated Chromium profiles', { timeout: 180_000 }, async () => {
  const one = shotPng('https://shots.example/alpha.png');
  const two = shotPng('https://shots.example/beta.png');
  assert.notDeepEqual(one, two);
  assert.equal(one[0], 0x89);
  assert.notDeepEqual(one, iconPng('https://shots.example/alpha.png'));

  const feed = JSON.parse(readFileSync(FEED_PATH, 'utf8'));
  const titles = new Set((feed.items || []).map((item) => item.title || item.host));
  const externalA = [];
  const externalB = [];
  let srv;
  let cdpA;
  let cdpB;
  try {
    srv = await createDevServer({
      port: 0,
      apiOverrides: {
        '/api/enrich': mockEnrich,
        '/api/image': mockImage,
        '/api/discover': mockDiscover,
      },
    });
    const origin = srv.url;
    cdpA = await launchCdp();
    cdpB = await launchCdp();
    await prepare(cdpA, origin, externalA);
    await prepare(cdpB, origin, externalB);

    await open(cdpA, `${origin}/#discover`);
    await until(cdpA, `(() => {
      const img = document.querySelector('#deck .dcard.front .shotfull img');
      return !!(img && img.complete && img.naturalWidth > 0);
    })()`, 15000, 'discover screenshot');
    assert.equal(await cdpA.evalJs(`document.querySelector('#modeseg')`), null);
    assert.equal(await cdpA.evalJs(`document.querySelector('#nobg-gpu')`), null);
    assert.equal(await cdpA.evalJs(`document.querySelector('#deck iframe')`), null);
    const frontTitle = await cdpA.evalJs(`document.querySelector('#deck .dcard.front .dbar .t b')?.textContent || ''`);
    assert.ok(titles.has(frontTitle), `unexpected discover card: ${frontTitle}`);
    const frontId = await cdpA.evalJs(`document.querySelector('#deck .dcard.front')?.dataset.id || ''`);
    assert.ok(frontId);

    const bar = await rect(cdpA, '#deck .dcard.front #dbar');
    await drag(cdpA, bar.x + 48, bar.y + bar.h / 2, bar.x + 280, bar.y + bar.h / 2);
    await until(cdpA, `document.querySelector('#deck .dcard.front')?.dataset.id !== ${JSON.stringify(frontId)}`, 8000, 'swipe right');
    await pressKey(cdpA, 'z', 'KeyZ', 90);
    await until(cdpA, `document.querySelector('#deck .dcard.front')?.dataset.id === ${JSON.stringify(frontId)}`, 8000, 'undo swipe');

    await cdpA.evalJs(`document.querySelector('[data-tab="saved"]').click()`);
    await until(cdpA, `document.querySelector('#view-saved').hidden === false`, 5000, 'saved tab');
    await cdpA.evalJs(`(() => {
      document.querySelector('#paste').value = ${JSON.stringify(PASTE_URL)};
      document.querySelector('#paste-form').requestSubmit();
      return true;
    })()`);
    await until(cdpA, READ_ACME, 20000, 'enrich done');
    await until(cdpA, `(() => {
      const card = [...document.querySelectorAll('#grid .card')].find((el) => el.querySelector('.host')?.textContent === ${JSON.stringify(PASTE_HOST)});
      const img = card && card.querySelector('.shot img');
      if (!img || !img.src.startsWith('blob:') || !(img.naturalWidth > 0)) return null;
      if (card.querySelectorAll('.strip i').length < 2) return null;
      return true;
    })()`, 10000, 'saved screenshot and palette');
    await cdpA.evalJs(`(() => {
      const card = [...document.querySelectorAll('#grid .card')].find((el) => el.querySelector('.host')?.textContent === ${JSON.stringify(PASTE_HOST)});
      card.querySelector('[data-act="details"]').click();
      return true;
    })()`);
    await until(cdpA, `(() => {
      const fonts = [...document.querySelectorAll('#drawer .fontrow b')].map((el) => el.textContent);
      return fonts.includes('Fraunces') && fonts.includes('Inter') && document.querySelectorAll('#drawer .swatches .sw').length > 0;
    })()`, 5000, 'declared fonts');

    await reload(cdpA);
    await until(cdpA, READ_ACME, 15000, 'enrich persisted');
    await until(cdpA, `(() => {
      const card = [...document.querySelectorAll('#grid .card')].find((el) => el.querySelector('.host')?.textContent === ${JSON.stringify(PASTE_HOST)});
      const img = card && card.querySelector('.shot img');
      if (!img || !img.src.startsWith('blob:') || !(img.naturalWidth > 0)) return null;
      if (card.querySelectorAll('.strip i').length < 2) return null;
      return true;
    })()`, 15000, 'reloaded screenshot');

    await open(cdpB, `${origin}/`);
    await until(cdpB, `document.querySelector('#empty') && document.querySelector('#empty').hidden === false && document.querySelector('#n-saved').textContent === '0' && document.querySelectorAll('#grid .card').length === 0`, 15000, 'profile B empty');
    assert.equal(await cdpB.evalJs(`document.querySelector('#modeseg')`), null);
    assert.equal(await cdpB.evalJs(`document.querySelector('#nobg-gpu')`), null);

    await cdpA.evalJs(`(() => {
      const card = [...document.querySelectorAll('#grid .card')].find((el) => el.querySelector('.host')?.textContent === ${JSON.stringify(PASTE_HOST)});
      card.querySelector('[data-act="details"]').click();
      return true;
    })()`);
    await until(cdpA, `document.querySelector('#drawer [data-a="shot"]')`, 5000, 'view and snip');
    await cdpA.evalJs(`document.querySelector('#drawer [data-a="shot"]').click()`);
    await until(cdpA, `(() => {
      const img = document.querySelector('.live-body .shotfull img.shot-overlay-img');
      return !!(img && img.complete && img.naturalWidth > 0);
    })()`, 10000, 'shot overlay');
    const overflowY = await cdpA.evalJs(`getComputedStyle(document.querySelector('.live-body .shotfull')).overflowY`);
    assert.ok(overflowY === 'auto' || overflowY === 'scroll', `shot overlay overflowY is ${overflowY}`);
    await cdpA.evalJs(`document.querySelector('#btn-live-snip').click()`);
    await until(cdpA, `document.querySelector('#snip-layer')`, 5000, 'snip layer');
    const shot = await rect(cdpA, '.shot-overlay-img');
    await drag(cdpA, shot.x + 24, shot.y + 20, Math.min(shot.x + shot.w - 12, shot.x + 300), Math.min(shot.y + shot.h - 12, shot.y + 210));
    await until(cdpA, `document.querySelector('#snip-save') && document.querySelector('#snip-save').hidden === false`, 5000, 'snip save');
    await cdpA.evalJs(`(() => {
      document.querySelector('#snip-cat').value = 'Logo';
      document.querySelector('#snip-save').requestSubmit();
      return true;
    })()`);
    await until(cdpA, `document.querySelector('#snip-save.post-save') && document.querySelector('#snip-save.post-save').textContent.includes('Logos')`, 8000, 'snip saved');
    await cdpA.evalJs(`document.querySelector('#snip-save.post-save [data-bg="removed"]').click()`);
    await until(cdpA, `(() => {
      const img = document.querySelector('#snip-save.post-save .post-preview img');
      const removed = document.querySelector('#snip-save.post-save [data-bg="removed"]');
      if (!img || !removed || !removed.classList.contains('on')) return null;
      if (!img.src.startsWith('blob:') || img.src.includes('?t=') || !(img.naturalWidth > 0)) return null;
      return true;
    })()`, 15000, 'flat cutout');
    const cutout = await cdpA.evalJs(`(() => {
      const img = document.querySelector('#snip-save.post-save .post-preview img');
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let transparent = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] < 128) transparent++;
      return { transparent, src: img.src, w: canvas.width };
    })()`);
    assert.ok(cutout.transparent > 0, 'cutout has no transparent pixels');
    assert.ok(cutout.src.startsWith('blob:') && !cutout.src.includes('?t='));
    assert.ok(cutout.w > 0);

    await reload(cdpA);
    await cdpA.evalJs(`document.querySelector('[data-tab="snips"]').click()`);
    await until(cdpA, `(() => {
      const img = document.querySelector('#snip-groups .snip-card img');
      const removed = document.querySelector('#snip-groups [data-bg="removed"]');
      if (!img || !removed || !removed.classList.contains('on')) return null;
      if (document.querySelector('#snip-groups h2')?.textContent !== 'Logos') return null;
      if (!img.complete || !(img.naturalWidth > 0) || !img.src.startsWith('blob:') || img.src.includes('?t=')) return null;
      return true;
    })()`, 15000, 'snip persisted');

    const beforePhoto = externalA.length;
    const photo = await cdpA.evalJs(`(async () => {
      const bundle = await import('/vendor/photo-nobg.bundle.js');
      if (typeof bundle.removePhotoBackground !== 'function') return { error: 'bundle export missing' };
      const nobg = await import('/nobg.js');
      const img = document.querySelector('#snip-groups .snip-card img');
      const mark = window.__unhandled.length;
      try {
        const out = await nobg.makeNobg({ image: img.currentSrc || img.src, categoryKey: 'hero' }, { kind: 'photo' });
        return {
          method: out.method,
          reason: out.fallbackReason || '',
          png: typeof out.dataUrl === 'string' && out.dataUrl.startsWith('data:image/png'),
          unhandled: window.__unhandled.slice(mark),
        };
      } catch (err) {
        return { error: String(err && (err.stack || err.message) || err), unhandled: window.__unhandled.slice(mark) };
      }
    })()`);
    assert.equal(photo.error || '', '');
    assert.equal(photo.method, 'flat-fallback');
    assert.equal(photo.png, true);
    assert.deepEqual(photo.unhandled, []);
    assert.match(photo.reason, /\S/);
    assert.ok(externalA.slice(beforePhoto).some((url) => url.includes('staticimgly.com')), 'photo bundle did not request the model');

    await cdpA.evalJs(`document.querySelector('[data-tab="saved"]').click()`);
    await until(cdpA, `document.querySelector('#grid .card .host')?.textContent === ${JSON.stringify(PASTE_HOST)}`, 10000, 'saved card for skill');
    await cdpA.evalJs(`document.querySelector('#btn-select-skill').click()`);
    await cdpA.evalJs(`(() => {
      const card = [...document.querySelectorAll('#grid .card')].find((el) => el.querySelector('.host')?.textContent === ${JSON.stringify(PASTE_HOST)});
      card.querySelector('[data-act="select"]').click();
      return true;
    })()`);
    await until(cdpA, `document.querySelector('#btn-create-skill') && document.querySelector('#btn-create-skill').disabled === false`, 8000, 'create skill');
    await cdpA.evalJs(`document.querySelector('#btn-create-skill').click()`);
    await until(cdpA, `document.querySelector('#skill-modal')?.dataset.view === 'done'`, 15000, 'skill preview');
    const skillMd = await cdpA.evalJs(`document.querySelector('#skill-modal .skill-md')?.textContent || ''`);
    assert.ok(skillMd.includes('disable-model-invocation: true'));
    assert.equal(/https?:\/\//i.test(skillMd), false);
    assert.ok(lineCount(skillMd) < 500, `SKILL.md is ${lineCount(skillMd)} lines`);
    let downloadCount = await cdpA.evalJs('window.__downloads.length');
    await cdpA.evalJs(`document.querySelector('#skill-modal .skill-download').click()`);
    await until(cdpA, `window.__downloads.length > ${downloadCount}`, 8000, 'skill zip');
    const skillZip = await cdpA.evalJs(`window.__downloads[${downloadCount}]`);
    assert.match(skillZip.name, /\.zip$/);
    const skillFiles = readStoredZip(skillZip.base64);
    const skillEntry = [...skillFiles.keys()].find((name) => name.endsWith('/SKILL.md') || name === 'SKILL.md');
    assert.ok(skillEntry, [...skillFiles.keys()].join(','));
    const zippedSkill = skillFiles.get(skillEntry).toString('utf8');
    assert.ok(zippedSkill.includes('disable-model-invocation: true'));
    assert.equal(/https?:\/\//i.test(zippedSkill), false);
    assert.ok(lineCount(zippedSkill) < 500);

    await cdpA.evalJs(`(() => {
      document.querySelector('#gemini-key-panel').open = true;
      document.querySelector('#gemini-key-input').value = ${JSON.stringify(GEMINI_KEY)};
      document.querySelector('#btn-gemini-save').click();
      return true;
    })()`);
    await until(cdpA, `document.querySelector('#btn-create-gemini') && document.querySelector('#btn-create-gemini').hidden === false && (document.querySelector('#gemini-key-state')?.textContent || '').includes('this session')`, 5000, 'gemini key saved');
    const storedKey = await cdpA.evalJs(`sessionStorage.getItem('design-board-gemini-key')`);
    assert.equal(storedKey, GEMINI_KEY);
    assert.equal(await cdpA.evalJs(`localStorage.getItem('design-board-gemini-key')`), null);
    await cdpA.evalJs(`document.querySelector('#btn-create-gemini').click()`);
    await until(cdpA, `document.querySelector('#skill-modal .skill-fallback')?.textContent === 'Use free deterministic draft'`, 20000, 'gemini fallback');
    const geminiError = await cdpA.evalJs(`document.querySelector('#skill-modal .skill-error')?.textContent || ''`);
    assert.match(geminiError, /429/);
    assert.match(await cdpA.evalJs('window.__gemini || ""'), /generativelanguage\.googleapis\.com/);
    await cdpA.evalJs(`document.querySelector('#skill-modal .skill-fallback').click()`);
    await until(cdpA, `document.querySelector('#skill-modal')?.dataset.view === 'done' && (document.querySelector('#skill-modal .skill-badge')?.textContent || '') === 'Free draft'`, 15000, 'deterministic fallback');
    assert.equal(await cdpA.evalJs(`sessionStorage.getItem('design-board-gemini-key')`), GEMINI_KEY);

    downloadCount = await cdpA.evalJs('window.__downloads.length');
    await cdpA.evalJs(`document.querySelector('#btn-export').click()`);
    await until(cdpA, `window.__downloads.length > ${downloadCount}`, 8000, 'board export');
    const boardZip = await cdpA.evalJs(`window.__downloads[${downloadCount}]`);
    assert.match(boardZip.name, /^design-board-\d{4}-\d{2}-\d{2}\.zip$/);
    const boardFiles = readStoredZip(boardZip.base64);
    assert.ok(boardFiles.has('design-board.md'));
    assert.ok(boardFiles.has('design-board.json'));
    const boardMd = boardFiles.get('design-board.md').toString('utf8');
    const boardJson = boardFiles.get('design-board.json').toString('utf8');
    assert.equal(boardMd.includes(GEMINI_KEY), false);
    assert.equal(boardJson.includes(GEMINI_KEY), false);
    assert.equal(boardMd.includes('design-board-gemini-key'), false);
    assert.equal(boardJson.includes('design-board-gemini-key'), false);
    const board = JSON.parse(boardJson);
    assert.ok(board.sites.some((site) => String(site.url || '').startsWith(PASTE_URL)), JSON.stringify(board.sites.map((site) => site.url)));
    assert.ok(board.snips.length >= 1);
    const shots = [...boardFiles.keys()].filter((name) => name.startsWith('shots/'));
    const snips = [...boardFiles.keys()].filter((name) => name.startsWith('snips/') && name.endsWith('.png'));
    assert.ok(shots.length >= 1, shots.join(','));
    assert.ok(snips.length >= 1, snips.join(','));
    for (const name of [...shots, ...snips]) {
      assert.equal(boardFiles.get(name)[0], 0x89, name);
    }

    const cleared = await cdpA.evalJs(`(() => {
      document.querySelector('#btn-gemini-clear').click();
      return {
        session: sessionStorage.getItem('design-board-gemini-key'),
        local: localStorage.getItem('design-board-gemini-key'),
        hidden: document.querySelector('#btn-create-gemini').hidden,
        state: document.querySelector('#gemini-key-state').textContent,
      };
    })()`);
    assert.equal(cleared.session, null);
    assert.equal(cleared.local, null);
    assert.equal(cleared.hidden, true);
    assert.match(cleared.state, /No key saved/);

    const toggled = await cdpA.evalJs(`(() => {
      document.querySelector('#btn-theme').click();
      const first = document.documentElement.dataset.theme;
      document.querySelector('#btn-theme').click();
      const second = document.documentElement.dataset.theme;
      return { first, second, stored: localStorage.getItem('db-theme') };
    })()`);
    assert.ok(toggled.first === 'light' || toggled.first === 'dark');
    assert.ok(toggled.second === 'light' || toggled.second === 'dark');
    assert.notEqual(toggled.first, toggled.second);
    assert.equal(toggled.stored, toggled.second);
    assert.deepEqual(await cdpA.evalJs('window.__unhandled'), []);
    await reload(cdpA);
    const theme = await cdpA.evalJs(`({ theme: document.documentElement.dataset.theme, stored: localStorage.getItem('db-theme') })`);
    assert.equal(theme.theme, toggled.second);
    assert.equal(theme.stored, toggled.second);

    assert.deepEqual(externalA.filter((url) => !url.includes('staticimgly.com')), []);
    assert.deepEqual(externalB, []);
    assert.deepEqual(await cdpA.evalJs('window.__unhandled'), []);
    assert.deepEqual(await cdpB.evalJs('window.__unhandled'), []);
    assert.equal(cdpA.consoleErrors().length, 0);
    assert.equal(cdpA.networkErrors().length, 0);
    assert.equal(cdpB.consoleErrors().length, 0);
    assert.equal(cdpB.networkErrors().length, 0);
  } catch (err) {
    const notes = [];
    if (cdpA) notes.push(`A console: ${JSON.stringify(cdpA.consoleErrors())}`);
    if (cdpA) notes.push(`A network: ${JSON.stringify(cdpA.networkErrors())}`);
    if (cdpB) notes.push(`B console: ${JSON.stringify(cdpB.consoleErrors())}`);
    if (cdpB) notes.push(`B network: ${JSON.stringify(cdpB.networkErrors())}`);
    if (externalA.length) notes.push(`A external: ${externalA.join(' | ')}`);
    err.message += notes.length ? `\n${notes.join('\n')}` : '';
    throw err;
  } finally {
    await Promise.allSettled([
      (async () => { if (cdpA) await cdpA.close(); })(),
      (async () => { if (cdpB) await cdpB.close(); })(),
      (async () => { if (srv) await srv.close(); })(),
    ]);
  }
});
