import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const nobgSrc = readFileSync(new URL('../public/nobg.js', import.meta.url), 'utf8');
const snipSrc = readFileSync(new URL('../public/snip.js', import.meta.url), 'utf8');

function solidCard(size = 32) {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const mark = x >= 11 && x <= 20 && y >= 11 && y <= 20;
      data[i] = mark ? 200 : 255;
      data[i + 1] = mark ? 20 : 255;
      data[i + 2] = mark ? 20 : 255;
      data[i + 3] = 255;
    }
  }
  return data;
}

class FakeCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this.ensure();
  }
  ensure() {
    const n = this.canvas.width * this.canvas.height * 4;
    if (!this.data || this.data.length !== n) this.data = new Uint8ClampedArray(n);
  }
  drawImage(src, a, b, c, d, e, f, g, h) {
    let srcData, srcW, srcH;
    if (src && src.pixels) {
      srcData = src.pixels;
      srcW = src.naturalWidth;
      srcH = src.naturalHeight;
    } else if (src && src._ctx) {
      srcData = src._ctx.data;
      srcW = src.width;
      srcH = src.height;
    } else return;
    const argc = arguments.length;
    let cropX = 0, cropY = 0, cropW = srcW, cropH = srcH, destX = 0, destY = 0, destW = srcW, destH = srcH;
    if (argc === 3) {
      destX = a; destY = b; destW = srcW; destH = srcH;
    } else if (argc === 5) {
      destX = a; destY = b; destW = c; destH = d;
    } else {
      cropX = a; cropY = b; cropW = c; cropH = d; destX = e; destY = f; destW = g; destH = h;
    }
    const dw = Math.max(1, destW), dh = Math.max(1, destH);
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const ox = Math.min(srcW - 1, Math.max(0, cropX + Math.floor(x * cropW / dw)));
        const oy = Math.min(srcH - 1, Math.max(0, cropY + Math.floor(y * cropH / dh)));
        const dxp = Math.round(destX + x);
        const dyp = Math.round(destY + y);
        if (dxp < 0 || dyp < 0 || dxp >= this.canvas.width || dyp >= this.canvas.height) continue;
        const si = (oy * srcW + ox) * 4;
        const di = (dyp * this.canvas.width + dxp) * 4;
        this.data[di] = srcData[si];
        this.data[di + 1] = srcData[si + 1];
        this.data[di + 2] = srcData[si + 2];
        this.data[di + 3] = srcData[si + 3];
      }
    }
  }
  getImageData() {
    return { data: this.data, width: this.canvas.width, height: this.canvas.height };
  }
  putImageData(img) { this.data = img.data; }
  createImageData(w, h) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  }
}

class FakeCanvas {
  constructor() {
    this._w = 300;
    this._h = 150;
    this._ctx = null;
  }
  get width() { return this._w; }
  set width(v) {
    this._w = v;
    if (this._ctx) this._ctx.data = new Uint8ClampedArray(this._w * this._h * 4);
  }
  get height() { return this._h; }
  set height(v) {
    this._h = v;
    if (this._ctx) this._ctx.data = new Uint8ClampedArray(this._w * this._h * 4);
  }
  getContext() {
    if (!this._ctx) this._ctx = new FakeCtx(this);
    else this._ctx.ensure();
    return this._ctx;
  }
  toDataURL() {
    const raw = this._ctx ? this._ctx.data : new Uint8ClampedArray();
    globalThis.__lastPixels = raw;
    return 'data:image/png;base64,' + Buffer.from(raw).toString('base64');
  }
  toBlob(cb, type) {
    const raw = this._ctx ? this._ctx.data : new Uint8ClampedArray();
    cb(new Blob([raw], { type: type || 'image/png' }));
  }
}

class FakeImage {
  constructor() {
    this.naturalWidth = 32;
    this.naturalHeight = 32;
    this.width = 32;
    this.height = 32;
    this.pixels = solidCard(32);
    this.crossOrigin = null;
    this.onload = null;
    this.onerror = null;
  }
  set src(_value) {
    queueMicrotask(() => { if (typeof this.onload === 'function') this.onload(); });
  }
}

class FakeFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buf) => {
      const type = blob.type || 'application/octet-stream';
      this.result = `data:${type};base64,${Buffer.from(buf).toString('base64')}`;
      if (this.onload) this.onload();
    }).catch((err) => {
      this.error = err;
      if (this.onerror) this.onerror(err);
    });
  }
}

function installBrowserShims() {
  globalThis.Image = FakeImage;
  globalThis.FileReader = FakeFileReader;
  globalThis.document = {
    body: {
      classList: { add() {}, remove() {} },
      append() {},
    },
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') return new FakeCanvas();
      return { style: {}, innerHTML: '', append() {}, remove() {}, click() {} };
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

installBrowserShims();
const nobg = await import('../public/nobg.js');
const snip = await import('../public/snip.js');

const banned = [
  'chrome.runtime',
  'captureVisibleTab',
  'bindGpuToggle',
  'openLive',
  'closeLive',
  '/api/settings/nobg',
  'postMessage',
  'extension',
  'photoOnServer',
];

test('nobg and snip drop desktop capture and server photo removal', () => {
  for (const src of [nobgSrc, snipSrc]) {
    for (const phrase of banned) assert.equal(src.includes(phrase), false, phrase);
    assert.equal(/\/api\/snips\/[^`'"]*\/download/.test(src), false);
    assert.doesNotMatch(src, /from\s+['"]node:/);
    assert.doesNotMatch(src, /from\s+['"]fs['"]/);
  }
  assert.match(nobgSrc, /import\(\s*['"]\.\/vendor\/photo-nobg\.bundle\.js['"]\s*\)/);
  assert.match(nobgSrc, /flat-fallback/);
  assert.match(snipSrc, /bustUrl/);
  assert.match(snipSrc, /shot-overlay-img/);
  assert.match(snipSrc, /#deck \.dcard\.front \.shotfull img/);
  assert.match(snipSrc, /downloadSnip\(s, kind\)/);
  assert.match(snipSrc, /onProgress/);
  assert.equal(nobgSrc.includes('?t='), false);
});

test('frozen nobg and snip exports are functions', () => {
  for (const name of ['makeNobg', 'removeFlatBackground', 'nobgFilename', 'downloadUrl', 'rasterizeSvg', 'canvasFromUrl']) {
    assert.equal(typeof nobg[name], 'function', name);
  }
  for (const name of ['openShotOverlay', 'closeShotOverlay', 'initSnip', 'loadSnips', 'renderSnips', 'currentSource', 'startSnipForCurrent', 'handleSnipKey', 'isSnipping', 'stopSnip', 'bustUrl']) {
    assert.equal(typeof snip[name], 'function', name);
  }
  assert.equal(nobg.nobgFilename({ sourceHost: 'www.linear.app', categoryKey: 'logo' }, 'original'), 'linear-app-logo.png');
  assert.equal(nobg.nobgFilename({ sourceHost: 'www.linear.app', categoryKey: 'logo' }), 'linear-app-logo-nobg.png');
});

test('bustUrl leaves blob and data URLs unchanged', () => {
  const blob = 'blob:http://localhost/8c1d0a2e-1111-2222-3333-444455556666';
  const data = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(snip.bustUrl(blob, 1710000000000), blob);
  assert.equal(snip.bustUrl('BLOB:http://localhost/abc', '9'), 'BLOB:http://localhost/abc');
  assert.equal(snip.bustUrl(data, 5), data);
  assert.equal(snip.bustUrl('DATA:image/png;base64,qq', 5), 'DATA:image/png;base64,qq');
  assert.equal(snip.bustUrl('https://example.com/shot.png', 42), 'https://example.com/shot.png?t=42');
  assert.equal(snip.bustUrl('/shots/hero.png', 'rev'), '/shots/hero.png?t=rev');
  assert.equal(snip.bustUrl('https://example.com/shot.png', ''), 'https://example.com/shot.png');
  assert.equal(snip.bustUrl(blob, ''), blob);
});

test('makeNobg flats a solid backdrop, runs an injected photo remover, and falls back', async () => {
  const flat = await nobg.makeNobg(
    { id: 1, image: 'https://example.com/card.png', categoryKey: 'hero' },
    { kind: 'auto', photoRemover: () => { throw new Error('should not run'); } },
  );
  assert.equal(flat.method, 'flat');
  assert.equal(flat.photoLike, false);
  assert.ok(flat.coverage >= 0.55);
  assert.match(flat.dataUrl, /^data:image\/png/);
  const px = globalThis.__lastPixels;
  assert.equal(px[3], 0);
  const center = (16 * 32 + 16) * 4;
  assert.equal(px[center + 3], 255);
  assert.ok(px[center] > 100);

  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const expected = 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
  const events = [];
  const onProgress = (key, current, total) => { events.push([key, current, total]); };
  let received;
  const photo = await nobg.makeNobg(
    { id: 2, image: 'blob:http://local/src', categoryKey: 'hero' },
    {
      kind: 'photo',
      onProgress,
      photoRemover: async (blob, opts) => {
        received = { blob, onProgress: opts.onProgress };
        opts.onProgress('fetch:onnx', 2, 5);
        return new Blob([bytes], { type: 'image/png' });
      },
    },
  );
  assert.equal(photo.method, 'photo');
  assert.equal(photo.dataUrl, expected);
  assert.ok(received.blob instanceof Blob);
  assert.ok(received.blob.size > 0);
  assert.equal(received.onProgress, onProgress);
  assert.deepEqual(events, [['fetch:onnx', 2, 5]]);

  const dataUrlPhoto = await nobg.makeNobg(
    { id: 4, image: 'https://example.com/card.png', categoryKey: 'hero' },
    { kind: 'photo', photoRemover: async () => 'data:image/png;base64,aaaa' },
  );
  assert.equal(dataUrlPhoto.method, 'photo');
  assert.equal(dataUrlPhoto.dataUrl, 'data:image/png;base64,aaaa');

  const fallen = await nobg.makeNobg(
    { id: 3, image: 'https://example.com/card.png', categoryKey: 'hero' },
    { kind: 'photo', photoRemover: () => { throw new Error('CDN blocked'); } },
  );
  assert.equal(fallen.method, 'flat-fallback');
  assert.equal(fallen.fallbackReason, 'CDN blocked');
  assert.match(fallen.dataUrl, /^data:image\/png/);
  assert.equal(globalThis.__lastPixels[3], 0);
});

test('openShotOverlay shows the screenshot and closeShotOverlay clears it', () => {
  const els = new Map();
  const title = { innerHTML: '' };
  const body = { innerHTML: 'stale' };
  const overlay = { hidden: true };
  els.set('#live-title', title);
  els.set('#live-body', body);
  els.set('#live-overlay', overlay);
  const S = { tab: 'saved', counts: {}, liveItem: null, drawerId: null };
  const toasts = [];
  snip.initSnip({
    api: async () => { throw new Error('unused'); },
    esc: (s) => String(s ?? ''),
    toast: (m) => { toasts.push(String(m)); },
    S,
    $: (sel) => els.get(sel) || null,
    openSite() {},
    refreshTabCounts() {},
    downloadSnip() {},
  });

  snip.openShotOverlay({ id: 7, title: 'Linear', host: 'linear.app', url: 'https://linear.app/', shot: 'blob:http://local/shot' });
  assert.equal(overlay.hidden, false);
  assert.equal(S.liveItem.id, 7);
  assert.match(title.innerHTML, /Linear/);
  assert.match(body.innerHTML, /class="shotfull"/);
  assert.match(body.innerHTML, /class="shot-overlay-img"/);
  assert.match(body.innerHTML, /src="blob:http:\/\/local\/shot"/);
  assert.match(body.innerHTML, /crossorigin="anonymous"/);
  assert.equal(body.innerHTML.includes('?t='), false);

  snip.openShotOverlay({ id: 8, title: 'Empty', host: 'empty.test', url: 'https://empty.test/' });
  assert.match(body.innerHTML, /Screenshot not captured yet — close this and try Re-capture in the details panel\./);
  assert.equal(body.innerHTML.includes('shot-overlay-img'), false);

  snip.startSnipForCurrent();
  assert.equal(toasts.at(-1), 'Screenshot isn’t loaded yet. Close this and try Re-capture in the details panel.');

  snip.closeShotOverlay();
  assert.equal(overlay.hidden, true);
  assert.equal(body.innerHTML, '');
  assert.equal(S.liveItem, null);
  assert.equal(snip.isSnipping(), false);
});
