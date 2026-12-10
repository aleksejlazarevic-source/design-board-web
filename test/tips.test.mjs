import assert from 'node:assert/strict';
import test from 'node:test';
import { createDevServer } from '../scripts/dev-server.mjs';
import { launchCdp } from './cdp.mjs';
import {
  TIPS,
  TIPS_STORAGE_KEY,
  computeTipPosition,
  loadTipState,
  saveTipState,
  shouldShowTip,
} from '../public/tips.js';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { data[key] = String(value); },
    dump() { return data; },
  };
}

function overlaps(a, b) {
  if (!a || !b) return false;
  const aw = a.w ?? a.width;
  const ah = a.h ?? a.height;
  const bw = b.w ?? b.width;
  const bh = b.h ?? b.height;
  const ax = a.x ?? a.left;
  const ay = a.y ?? a.top;
  const bx = b.x ?? b.left;
  const by = b.y ?? b.top;
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function tipBox(pos, width, height) {
  return { left: pos.left, top: pos.top, width, height, right: pos.left + width, bottom: pos.top + height };
}

test('tip state is per-tab, and Skip tips is separate from Got it', () => {
  const fresh = loadTipState(memoryStorage());
  assert.deepEqual(fresh, { seen: {}, dismissedAll: false });
  assert.equal(shouldShowTip('saved', fresh), true);
  assert.equal(shouldShowTip('discover', fresh), true);
  assert.equal(shouldShowTip('snips', fresh), true);
  assert.equal(shouldShowTip('missing', fresh), false);

  const store = memoryStorage();
  assert.equal(saveTipState({ seen: { saved: true }, dismissedAll: false }, store), true);
  const seenSaved = loadTipState(store);
  assert.equal(seenSaved.seen.saved, true);
  assert.equal(seenSaved.seen.discover, undefined);
  assert.equal(seenSaved.dismissedAll, false);
  assert.equal(shouldShowTip('saved', seenSaved), false);
  assert.equal(shouldShowTip('discover', seenSaved), true);
  assert.equal(shouldShowTip('snips', seenSaved), true);
  assert.equal(shouldShowTip('saved', seenSaved, { force: true }), true);

  assert.equal(saveTipState({ seen: { saved: true, snips: true }, dismissedAll: true }, store), true);
  const skipped = loadTipState(store);
  assert.equal(skipped.dismissedAll, true);
  assert.equal(skipped.seen.snips, true);
  assert.equal(shouldShowTip('discover', skipped), false);
  assert.equal(shouldShowTip('snips', skipped), false);
  assert.equal(shouldShowTip('discover', skipped, { force: true }), true);
  assert.equal(shouldShowTip('discover', skipped, { force: true, obscured: true }), false);
  assert.equal(shouldShowTip('saved', { seen: {} }, { obscured: true }), false);

  const broken = memoryStorage({ [TIPS_STORAGE_KEY]: '{' });
  assert.deepEqual(loadTipState(broken), { seen: {}, dismissedAll: false });
  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.deepEqual(loadTipState(denied), { seen: {}, dismissedAll: false });
  assert.equal(saveTipState({ seen: { saved: true }, dismissedAll: true }, denied), false);
  assert.equal(store.dump()[TIPS_STORAGE_KEY].includes('"dismissedAll":true'), true);
});

test('computeTipPosition stays on screen and off the anchor', () => {
  const width = 320;
  const height = 180;
  const savedAnchor = { left: 260, top: 180, width: 760, height: 58 };
  const saved = computeTipPosition({
    anchorRect: savedAnchor,
    tipWidth: width,
    tipHeight: height,
    viewport: { width: 1280, height: 800 },
    placement: 'bottom-end',
    margin: 12,
  });
  const savedTip = tipBox(saved, width, height);
  assert.equal(overlaps(savedTip, { ...savedAnchor, right: savedAnchor.left + savedAnchor.width, bottom: savedAnchor.top + savedAnchor.height, w: savedAnchor.width, h: savedAnchor.height, x: savedAnchor.left, y: savedAnchor.top }), false);
  assert.ok(saved.top >= savedAnchor.top + savedAnchor.height);
  assert.ok(saved.left >= 12 && saved.top >= 12);
  assert.ok(saved.left + width <= 1280 - 12);
  assert.ok(saved.top + height <= 800 - 12);
  assert.equal(saved.arrow, 'top');

  const controls = { left: 28, top: 700, width: 1224, height: 62 };
  const discover = computeTipPosition({
    anchorRect: controls,
    tipWidth: width,
    tipHeight: height,
    viewport: { width: 1280, height: 800 },
    placement: 'top-end',
    margin: 12,
  });
  const discoverTip = tipBox(discover, width, height);
  assert.equal(overlaps(discoverTip, { x: controls.left, y: controls.top, w: controls.width, h: controls.height }), false);
  assert.ok(discover.top + height <= controls.top);
  assert.ok(discover.left >= 12 && discover.top >= 12);
  assert.ok(discover.left + width <= 1280 - 12);
  assert.ok(discover.top + height <= 800 - 12);
  assert.notEqual(discover.left, saved.left);
  assert.notEqual(discover.top, saved.top);

  const cornerAnchor = { left: 1180, top: 760, width: 80, height: 30 };
  const clamped = computeTipPosition({
    anchorRect: cornerAnchor,
    tipWidth: width,
    tipHeight: 200,
    viewport: { width: 1280, height: 800 },
    placement: 'bottom-end',
    margin: 12,
  });
  const clampedTip = tipBox(clamped, width, 200);
  assert.ok(clamped.left >= 12 && clamped.top >= 12);
  assert.ok(clamped.left + width <= 1280 - 12);
  assert.ok(clamped.top + 200 <= 800 - 12);
  assert.equal(overlaps(clampedTip, { x: cornerAnchor.left, y: cornerAnchor.top, w: cornerAnchor.width, h: cornerAnchor.height }), false);

  const blocked = { left: 40, top: 84, width: 180, height: 160 };
  const anchor = { left: 40, top: 40, width: 180, height: 36 };
  const nudged = computeTipPosition({
    anchorRect: anchor,
    obstacles: [blocked],
    tipWidth: 200,
    tipHeight: 80,
    viewport: { width: 900, height: 700 },
    placement: 'bottom-end',
    margin: 12,
  });
  const nudgedTip = tipBox(nudged, 200, 80);
  assert.equal(overlaps(nudgedTip, { x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }), false);
  assert.equal(overlaps(nudgedTip, { x: blocked.left, y: blocked.top, w: blocked.width, h: blocked.height }), false);
  assert.ok(nudged.left >= anchor.left + anchor.width);

  const fallback = computeTipPosition({
    anchorRect: null,
    tipWidth: width,
    tipHeight: height,
    viewport: { width: 1000, height: 600 },
    margin: 12,
  });
  assert.equal(fallback.left, 1000 - width - 12);
  assert.equal(fallback.top, 600 - height - 12);
  assert.equal(fallback.arrow, 'none');
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function mockImage(_req, res) {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(PNG);
}

function overlapsBox(a, b) {
  if (!a || !b || a.w < 2 || a.h < 2 || b.w < 2 || b.h < 2) return false;
  const iw = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const ih = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return iw > 1 && ih > 1;
}

function gapBetween(a, b) {
  const x = a.x + a.w < b.x ? b.x - (a.x + a.w) : b.x + b.w < a.x ? a.x - (b.x + b.w) : 0;
  const y = a.y + a.h < b.y ? b.y - (a.y + a.h) : b.y + b.h < a.y ? a.y - (b.y + b.h) : 0;
  return Math.hypot(x, y);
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
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timeout: ${label || String(expression).slice(0, 160)}${last != null ? ` (${last})` : ''}`);
}

async function open(cdp, url) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  const loaded = cdp.waitEvent('Page.loadEventFired', 20000);
  const nav = await cdp.send('Page.navigate', { url });
  if (nav.errorText) throw new Error(nav.errorText);
  await loaded;
}

async function reload(cdp) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  const loaded = cdp.waitEvent('Page.loadEventFired', 20000);
  await cdp.send('Page.reload', { ignoreCache: true });
  await loaded;
}

async function box(cdp, selector) {
  return cdp.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, hidden: !!el.hidden || !!el.closest('[hidden]') };
  })()`);
}

function tipVisibleExpr(tab, title) {
  return `(() => {
    const el = document.querySelector('#tip-pop');
    if (!el || el.hidden || el.dataset.tab !== ${JSON.stringify(tab)}) return false;
    return el.querySelector('h3') && el.querySelector('h3').textContent === ${JSON.stringify(title)};
  })()`;
}

test('first-visit tips move with the tab and stay dismissible', { timeout: 90_000 }, async () => {
  let srv;
  let cdp;
  try {
    srv = await createDevServer({ port: 0, apiOverrides: { '/api/image': mockImage } });
    cdp = await launchCdp();
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await open(cdp, `${srv.url}/`);
    await until(cdp, tipVisibleExpr('saved', TIPS.saved.title), 15000, 'saved tip');
    const savedText = await cdp.evalJs(`document.querySelector('#tip-pop').innerText`);
    assert.match(savedText, /1 \/ 3/);
    assert.match(savedText, /Paste any URL here/);
    assert.equal(await cdp.evalJs(`document.querySelector('#tip-pop').getAttribute('role')`), 'status');
    assert.equal(await cdp.evalJs(`getComputedStyle(document.querySelector('#tip-pop')).position`), 'fixed');
    assert.equal(await cdp.evalJs(`getComputedStyle(document.querySelector('#tip-pop')).zIndex`), '40');
    const savedTip = await box(cdp, '#tip-pop');
    assert.ok(savedTip.w <= 321 && savedTip.w >= 240, `saved tip width ${savedTip.w}`);
    assert.equal(overlapsBox(savedTip, await box(cdp, '#paste')), false);
    assert.equal(overlapsBox(savedTip, await box(cdp, '#paste-form button')), false);
    assert.equal(overlapsBox(savedTip, await box(cdp, '.tab')), false);
    assert.equal(overlapsBox(savedTip, await box(cdp, '#paste-form')), false);

    await cdp.evalJs(`document.querySelector('#tip-pop [data-tip-act="got-it"]').click()`);
    await until(cdp, `(() => { const el = document.querySelector('#tip-pop'); return !el || el.hidden; })()`, 5000, 'got it hides');
    const seen = await cdp.evalJs(`JSON.parse(localStorage.getItem(${JSON.stringify(TIPS_STORAGE_KEY)}))`);
    assert.equal(seen.seen.saved, true);
    assert.equal(seen.dismissedAll, undefined);

    await reload(cdp);
    await until(cdp, `document.querySelector('#empty') && document.querySelector('#empty').hidden === false`, 15000, 'reloaded board');
    await cdp.evalJs(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 250))))`);
    assert.equal(await cdp.evalJs(`(() => { const el = document.querySelector('#tip-pop'); return !!(el && !el.hidden); })()`), false);
    const persisted = await cdp.evalJs(`JSON.parse(localStorage.getItem(${JSON.stringify(TIPS_STORAGE_KEY)}))`);
    assert.equal(persisted.seen.saved, true);

    await cdp.evalJs(`document.querySelector('[data-tab="discover"]').click()`);
    await until(cdp, tipVisibleExpr('discover', TIPS.discover.title), 15000, 'discover tip');
    const discoverTip = await box(cdp, '#tip-pop');
    const controls = await box(cdp, '#controls');
    const deck = await box(cdp, '#deck');
    assert.ok(deck && deck.w > 200 && deck.h > 200, `deck should be rendered, got ${deck && deck.w}×${deck && deck.h}`);
    assert.ok(controls && controls.w > 40 && controls.h > 40, 'controls should be rendered');
    assert.ok(Math.abs(discoverTip.x - savedTip.x) > 24 || Math.abs(discoverTip.y - savedTip.y) > 24, 'tip should move to the Discover area');
    assert.ok(gapBetween(discoverTip, controls) < 80, `discover tip is ${gapBetween(discoverTip, controls)}px from controls`);
    assert.equal(overlapsBox(discoverTip, deck), false, 'discover tip overlaps #deck');
    assert.equal(overlapsBox(discoverTip, controls), false, 'discover tip overlaps #controls');
    assert.equal(overlapsBox(discoverTip, await box(cdp, '#controls .ctl')), false);
    assert.equal(overlapsBox(discoverTip, await box(cdp, '.tab')), false);
    assert.equal(overlapsBox(discoverTip, await box(cdp, '#dbar')), false);
    const discoverText = await cdp.evalJs(`document.querySelector('#tip-pop').innerText`);
    assert.match(discoverText, /2 \/ 3/);
    assert.match(discoverText, /Swipe through curated sites/);

    await cdp.evalJs(`document.querySelector('[data-tab="snips"]').click()`);
    await until(cdp, tipVisibleExpr('snips', TIPS.snips.title), 10000, 'snips tip');
    await cdp.evalJs(`window.__tipSettle = null`);
    await until(cdp, `(() => {
      const el = document.querySelector('#tip-pop');
      if (!el || el.hidden || el.dataset.tab !== 'snips') return false;
      const r = el.getBoundingClientRect();
      const prev = window.__tipSettle;
      window.__tipSettle = { x: r.x, y: r.y };
      return !!prev && Math.abs(prev.x - r.x) < 0.5 && Math.abs(prev.y - r.y) < 0.5;
    })()`, 5000, 'snips tip settled');
    const snipsText = await cdp.evalJs(`document.querySelector('#tip-pop').innerText`);
    assert.match(snipsText, /3 \/ 3/);
    assert.match(snipsText, /Clip visual details/);
    assert.match(snipsText, /cropped pieces of websites/);
    const snipsTip = await box(cdp, '#tip-pop');
    assert.ok(Math.abs(snipsTip.x - discoverTip.x) > 24 || Math.abs(snipsTip.y - discoverTip.y) > 24, 'tip should move to the Snips area');
    assert.equal(overlapsBox(snipsTip, await box(cdp, '.tab')), false);

    await cdp.evalJs(`document.querySelector('#tip-pop [data-tip-act="skip"]').click()`);
    await until(cdp, `(() => { const el = document.querySelector('#tip-pop'); return !el || el.hidden; })()`, 5000, 'skip hides');
    const skipped = await cdp.evalJs(`JSON.parse(localStorage.getItem(${JSON.stringify(TIPS_STORAGE_KEY)}))`);
    assert.equal(skipped.dismissedAll, true);

    await cdp.evalJs(`document.querySelector('[data-tab="discover"]').click()`);
    await until(cdp, `document.querySelector('#view-discover').hidden === false`, 5000, 'back to discover');
    await cdp.evalJs(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 300))))`);
    assert.equal(await cdp.evalJs(`(() => { const el = document.querySelector('#tip-pop'); return !!(el && !el.hidden); })()`), false);

    await cdp.evalJs(`document.querySelector('#btn-tips').click()`);
    await until(cdp, tipVisibleExpr('discover', TIPS.discover.title), 5000, 'replay tip');
    await cdp.evalJs(`document.querySelector('#btn-tips').click()`);
    await until(cdp, `(() => { const el = document.querySelector('#tip-pop'); return !el || el.hidden; })()`, 5000, 'replay toggles closed');

    assert.deepEqual(cdp.consoleErrors(), []);
    assert.deepEqual(cdp.networkErrors(), []);
  } finally {
    await Promise.allSettled([
      (async () => { if (cdp) await cdp.close(); })(),
      (async () => { if (srv) await srv.close(); })(),
    ]);
  }
});

function tipHiddenExpr() {
  return `(() => { const el = document.querySelector('#tip-pop'); return !el || el.hidden; })()`;
}

test('a seen or skipped tab hides the tip that was open on the previous tab', { timeout: 90_000 }, async () => {
  let srv;
  let cdp;
  try {
    srv = await createDevServer({ port: 0, apiOverrides: { '/api/image': mockImage } });
    cdp = await launchCdp();
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await open(cdp, `${srv.url}/`);
    await until(cdp, tipVisibleExpr('saved', TIPS.saved.title), 15000, 'saved tip');

    await cdp.evalJs(`localStorage.setItem(${JSON.stringify(TIPS_STORAGE_KEY)}, JSON.stringify({ seen: { discover: true } }))`);
    await cdp.evalJs(`document.querySelector('[data-tab="discover"]').click()`);
    await until(cdp, `document.querySelector('#view-discover').hidden === false`, 8000, 'discover view');
    await until(cdp, `document.querySelector('#deck') && document.querySelector('#deck').getBoundingClientRect().height > 200`, 8000, 'deck rendered');
    await cdp.evalJs(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 300))))`);
    assert.equal(await cdp.evalJs(tipHiddenExpr()), true, 'seen Discover tab should hide the Saved tip');

    const deck = await box(cdp, '#deck');
    const controls = await box(cdp, '#controls');
    assert.ok(deck && deck.w > 200 && deck.h > 200, 'deck is rendered');
    assert.ok(controls && controls.h > 40, 'controls are rendered');

    await cdp.evalJs(`document.querySelector('[data-tab="saved"]').click()`);
    await until(cdp, `document.querySelector('#view-saved').hidden === false`, 8000, 'back to saved');
    await cdp.evalJs(`(() => { const el = document.querySelector('#tip-pop'); if (el && !el.hidden) el.querySelector('[data-tip-act="close"]').click(); return true; })()`);
    await until(cdp, tipHiddenExpr(), 5000, 'close saved tip');
    await cdp.evalJs(`localStorage.setItem(${JSON.stringify(TIPS_STORAGE_KEY)}, JSON.stringify({ seen: { saved: true }, dismissedAll: true }))`);
    await cdp.evalJs(`document.querySelector('#btn-tips').click()`);
    await until(cdp, tipVisibleExpr('saved', TIPS.saved.title), 5000, 'force-open saved tip');
    await cdp.evalJs(`document.querySelector('[data-tab="discover"]').click()`);
    await until(cdp, `document.querySelector('#view-discover').hidden === false`, 8000, 'discover after skip');
    await cdp.evalJs(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 300))))`);
    assert.equal(await cdp.evalJs(tipHiddenExpr()), true, 'Discover should hide a force-opened tip when tips are skipped');

    await cdp.evalJs(`localStorage.removeItem(${JSON.stringify(TIPS_STORAGE_KEY)})`);
    await cdp.evalJs(`document.querySelector('[data-tab="discover"]').click()`);
    await until(cdp, tipVisibleExpr('discover', TIPS.discover.title), 8000, 'fresh discover tip');
    const discoverTip = await box(cdp, '#tip-pop');
    const deckBox = await box(cdp, '#deck');
    const controlsBox = await box(cdp, '#controls');
    assert.equal(overlapsBox(discoverTip, deckBox), false, 'discover tip overlaps #deck');
    assert.equal(overlapsBox(discoverTip, controlsBox), false, 'discover tip overlaps #controls');
    assert.ok(gapBetween(discoverTip, controlsBox) < 80, `discover tip is ${gapBetween(discoverTip, controlsBox)}px from controls`);

    assert.deepEqual(cdp.consoleErrors(), []);
    assert.deepEqual(cdp.networkErrors(), []);
  } finally {
    await Promise.allSettled([
      (async () => { if (cdp) await cdp.close(); })(),
      (async () => { if (srv) await srv.close(); })(),
    ]);
  }
});
