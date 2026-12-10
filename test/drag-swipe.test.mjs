import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createClientApi } from '../public/client-api.js';
import { createDevServer } from '../scripts/dev-server.mjs';
import { launchCdp } from './cdp.mjs';

const ORIGIN = 'https://design-board-web.vercel.app';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function extractFunction(src, name) {
  const token = `function ${name}(`;
  const start = src.indexOf(token);
  assert.ok(start >= 0, `missing ${name}`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

function stubStore() {
  const items = [];
  return {
    items,
    async counts() {
      return {
        saved: items.filter((row) => row.state === 'saved').length,
        queued: items.filter((row) => row.state === 'queued').length,
        discarded: 0,
        snips: 0,
        skills: 0,
      };
    },
    async getAllItems() { return items.map((row) => ({ ...row })); },
    async getItem(id) { return items.find((row) => row.id === id) || null; },
    async getItemByUrlKey(key) { return items.find((row) => row.urlKey === key) || null; },
    async addItem(item) {
      const row = { ...item, id: items.length + 1 };
      items.push(row);
      return { ...row };
    },
    async updateItem(id, patch) {
      const row = items.find((item) => item.id === id);
      if (!row) return null;
      Object.assign(row, patch);
      return { ...row };
    },
  };
}

test('same-origin drops are ignored and POST /add rejects internal API URLs', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const isSelfApiOrOriginUrl = new Function(`return (${extractFunction(app, 'isSelfApiOrOriginUrl')})`)();
  const shot = `${ORIGIN}/api/image?url=${encodeURIComponent('https://cdn.example/shot.png')}&kind=shot`;
  assert.equal(isSelfApiOrOriginUrl(shot, ORIGIN), true);
  assert.equal(isSelfApiOrOriginUrl(`${ORIGIN}/`, ORIGIN), true);
  assert.equal(isSelfApiOrOriginUrl('/api/image?url=1&kind=shot', ORIGIN), true);
  assert.equal(isSelfApiOrOriginUrl('https://dropped-example.com', ORIGIN), false);
  assert.equal(isSelfApiOrOriginUrl('dropped-example.com', ORIGIN), false);
  assert.equal(isSelfApiOrOriginUrl('design-board-web.vercel.app/api/image?url=x', ORIGIN), true);
  assert.equal(isSelfApiOrOriginUrl('/api/image?url=x', ORIGIN), true);
  assert.equal(isSelfApiOrOriginUrl('https://cdn.example/api/image?kind=shot', ORIGIN), false);
  assert.equal(isSelfApiOrOriginUrl('http://[', ORIGIN), false);
  assert.equal(isSelfApiOrOriginUrl(shot, ''), false);

  const prev = globalThis.location;
  globalThis.location = { origin: ORIGIN };
  try {
    const store = stubStore();
    const { api } = createClientApi({
      store,
      fetchImpl: async () => { throw new Error('offline'); },
      geminiKeyStore: { get() { return ''; }, set() {}, clear() {}, isPersisted() { return false; } },
    });
    const rejected = await api('/add', 'POST', {
      urls: [shot, `${ORIGIN}/api/enrich`, `${ORIGIN}/api/discover`],
    });
    assert.equal(rejected.results.length, 3);
    for (const row of rejected.results) {
      assert.equal(row.error, 'Cannot save internal API URL');
      assert.match(row.url, /\/api\//);
    }
    assert.equal(store.items.length, 0);
    const external = await api('/add', 'POST', { urls: ['https://dropped-example.com'] });
    assert.equal(external.results[0].added, true);
    assert.equal(external.results[0].item.host, 'dropped-example.com');
    const otherApi = await api('/add', 'POST', { urls: ['https://cdn.example/api/image?kind=shot'] });
    assert.equal(otherApi.results[0].added, true);
    assert.notEqual(otherApi.results[0].error, 'Cannot save internal API URL');
  } finally {
    if (prev === undefined) delete globalThis.location;
    else globalThis.location = prev;
  }
});

function mockImage(_req, res) {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(PNG);
}

function mockEnrich(req, res) {
  const raw = req.body && typeof req.body.url === 'string' ? req.body.url : 'https://dropped-example.com/';
  let host = 'dropped-example.com';
  try { host = new URL(raw).hostname.replace(/^www\./, ''); } catch { /* fixture host */ }
  res.status(200).json({
    url: raw,
    host,
    title: host,
    description: 'Offline fixture',
    enrich: 'partial',
    note: 'offline fixture',
  });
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

async function drag(cdp, x1, y1, x2, y2) {
  const move = (type, x, y, buttons) => cdp.send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons, clickCount: 1,
  });
  await move('mousePressed', x1, y1, 1);
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    await move('mouseMoved', x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps, 1);
  }
  await move('mouseReleased', x2, y2, 0);
}

const READ_SAVED = `(async () => {
  const rows = await new Promise((resolve, reject) => {
    const open = indexedDB.open('design-board-web-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const req = db.transaction('items').objectStore('items').getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => { const all = req.result; db.close(); resolve(all); };
    };
  });
  return rows.filter((row) => row && row.state === 'saved').map((row) => ({ host: row.host || '', url: row.url || '' }));
})()`;

test('discover screenshot drag swipes the card and self-drops are not saved', { timeout: 90_000 }, async () => {
  let srv;
  let cdp;
  try {
    srv = await createDevServer({
      port: 0,
      apiOverrides: { '/api/image': mockImage, '/api/enrich': mockEnrich },
    });
    const origin = srv.url;
    cdp = await launchCdp();
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try{localStorage.setItem('db-tips-v1', JSON.stringify({ seen: { saved: true, discover: true, snips: true }, dismissedAll: true }));}catch(e){}`,
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    const nav = await cdp.send('Page.navigate', { url: `${origin}/#discover` });
    if (nav.errorText) throw new Error(nav.errorText);
    await until(cdp, `document.readyState === 'complete' && !!document.querySelector('#deck')`, 20000, 'discover shell');
    await until(cdp, `(() => {
      const img = document.querySelector('#deck .dcard.front .dbody .shotfull img');
      return !!(img && img.complete && img.naturalWidth > 0);
    })()`, 15000, 'discover screenshot');

    await cdp.evalJs(`(() => {
      window.__toasts = [];
      const root = document.querySelector('#toasts');
      new MutationObserver(() => {
        for (const el of document.querySelectorAll('#toasts .toast')) {
          const text = el.textContent || '';
          if (window.__toasts[window.__toasts.length - 1] !== text) window.__toasts.push(text);
        }
      }).observe(root, { childList: true, subtree: true });
      return true;
    })()`);

    const front = await cdp.evalJs(`(() => {
      const card = document.querySelector('#deck .dcard.front');
      const img = card.querySelector('.dbody .shotfull img');
      const shot = img.closest('.shotfull');
      const bar = card.querySelector('#dbar');
      const sr = shot.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const x = sr.x + 48;
      const y = sr.y + Math.min(64, sr.height / 2);
      const hit = document.elementFromPoint(x, y);
      const style = getComputedStyle(img);
      const shotStyle = getComputedStyle(shot);
      return {
        id: card.dataset.id,
        host: card.querySelector('.dbar .t span')?.textContent || '',
        saved: document.querySelector('#n-saved').textContent,
        x, y,
        hitImg: hit === img,
        barBottom: br.bottom,
        draggable: img.draggable,
        userDrag: style.getPropertyValue('-webkit-user-drag') || style.webkitUserDrag || '',
        userSelect: style.userSelect,
        cursor: shotStyle.cursor,
        overflowY: shotStyle.overflowY,
      };
    })()`);
    assert.equal(front.hitImg, true, 'drag starts on the screenshot, not the bar');
    assert.ok(front.y > front.barBottom, 'point is below #dbar');
    assert.equal(front.draggable, false);
    assert.equal(front.userDrag, 'none');
    assert.equal(front.userSelect, 'none');
    assert.equal(front.cursor, 'grab');
    assert.ok(front.overflowY === 'auto' || front.overflowY === 'scroll');
    assert.ok(front.host && !front.host.includes('127.0.0.1'), front.host);
    assert.equal(front.saved, '0');

    const prevented = await cdp.evalJs(`(() => {
      const card = document.querySelector('#deck .dcard.front');
      const ev = new DragEvent('dragstart', { bubbles: true, cancelable: true });
      card.dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`);
    assert.equal(prevented, true);
    const snipCursor = await cdp.evalJs(`(() => {
      document.body.classList.add('snipping');
      const cursor = getComputedStyle(document.querySelector('.dbody .shotfull')).cursor;
      document.body.classList.remove('snipping');
      return cursor;
    })()`);
    assert.equal(snipCursor, 'crosshair');

    await drag(cdp, front.x, front.y, front.x + 220, front.y);
    await until(cdp, `document.querySelector('#deck .dcard.front')?.dataset.id !== ${JSON.stringify(front.id)}`, 8000, 'swipe right');
    await until(cdp, `document.querySelector('#n-saved').textContent === '1'`, 8000, 'saved count');
    const savedRight = await until(cdp, `(async () => {
      const rows = await ${READ_SAVED};
      const hit = rows.find((row) => row.host === ${JSON.stringify(front.host)});
      return hit || null;
    })()`, 8000, 'saved discover site');
    assert.equal(savedRight.host, front.host);
    assert.ok(!savedRight.url.includes('/api/image'), savedRight.url);
    assert.ok(!savedRight.url.includes('127.0.0.1'), savedRight.url);
    assert.ok(!savedRight.host.includes('127.0.0.1'), savedRight.host);

    await until(cdp, `(() => {
      const img = document.querySelector('#deck .dcard.front .dbody .shotfull img');
      return !!(img && img.complete && img.naturalWidth > 0 && document.querySelector('#deck .dcard.front').dataset.id !== ${JSON.stringify(front.id)});
    })()`, 8000, 'next screenshot');
    const next = await cdp.evalJs(`(() => {
      const card = document.querySelector('#deck .dcard.front');
      const shot = card.querySelector('.dbody .shotfull');
      const sr = shot.getBoundingClientRect();
      return { id: card.dataset.id, host: card.querySelector('.dbar .t span')?.textContent || '', x: sr.x + 48, y: sr.y + Math.min(64, sr.height / 2) };
    })()`);
    assert.notEqual(next.host, front.host);
    await drag(cdp, next.x, next.y, next.x - 220, next.y);
    await until(cdp, `document.querySelector('#deck .dcard.front')?.dataset.id !== ${JSON.stringify(next.id)}`, 8000, 'swipe left');
    const afterSkip = await cdp.evalJs(READ_SAVED);
    assert.equal(afterSkip.length, 1);
    assert.equal(afterSkip[0].host, front.host);
    assert.equal(await cdp.evalJs(`document.querySelector('#n-saved').textContent`), '1');
    assert.equal(afterSkip.some((row) => row.host === next.host), false);

    const mark = await cdp.evalJs(`window.__toasts.length`);
    const selfUrl = `${origin}/api/image?url=${encodeURIComponent('https://cdn.example/shot.png')}&kind=shot`;
    const dropped = await cdp.evalJs(`(() => {
      const raw = ${JSON.stringify(selfUrl)};
      const dt = new DataTransfer();
      dt.setData('text/uri-list', raw);
      dt.setData('text/plain', raw);
      const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      document.dispatchEvent(ev);
      const start = new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
      document.documentElement.dispatchEvent(start);
      const blocked = 'https://blocked-internal.example/';
      const dt2 = new DataTransfer();
      dt2.setData('text/uri-list', blocked);
      dt2.setData('text/plain', blocked);
      const drop2 = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt2 });
      document.dispatchEvent(drop2);
      return { self: ev.defaultPrevented, internal: drop2.defaultPrevented, startPrevented: start.defaultPrevented };
    })()`);
    assert.equal(dropped.self, true);
    assert.equal(dropped.internal, true);
    assert.equal(dropped.startPrevented, false);
    await sleep(400);
    const savedAfterBad = await cdp.evalJs(READ_SAVED);
    assert.equal(savedAfterBad.length, 1);
    assert.equal(await cdp.evalJs(`document.querySelector('#n-saved').textContent`), '1');
    const freshToasts = await cdp.evalJs(`window.__toasts.slice(${mark})`);
    assert.deepEqual(freshToasts, []);

    await cdp.evalJs(`(() => {
      const url = 'https://dropped-example.com';
      const dt = new DataTransfer();
      dt.setData('text/uri-list', url);
      dt.setData('text/plain', url);
      document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return true;
    })()`);
    await until(cdp, `document.querySelector('#n-saved').textContent === '2'`, 8000, 'external drop saved');
    const savedDrop = await until(cdp, `(async () => {
      const rows = await ${READ_SAVED};
      return rows.find((row) => row.host === 'dropped-example.com') || null;
    })()`, 8000, 'dropped-example.com');
    assert.equal(savedDrop.host, 'dropped-example.com');
    assert.ok(savedDrop.url.startsWith('https://dropped-example.com'));

    await cdp.evalJs(`(() => {
      const url = 'dropped-bare.example';
      const dt = new DataTransfer();
      dt.setData('text/uri-list', url);
      dt.setData('text/plain', url);
      document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return true;
    })()`);
    await until(cdp, `document.querySelector('#n-saved').textContent === '3'`, 8000, 'schemeless external drop saved');
    const savedBare = await until(cdp, `(async () => {
      const rows = await ${READ_SAVED};
      return rows.find((row) => row.host === 'dropped-bare.example') || null;
    })()`, 8000, 'dropped-bare.example');
    assert.equal(savedBare.host, 'dropped-bare.example');
    assert.ok(savedBare.url.startsWith('https://dropped-bare.example'));

    const rejected = await cdp.evalJs(`(async () => {
      const { openStore } = await import('/store.js');
      const { createClientApi } = await import('/client-api.js');
      const store = await openStore();
      const { api } = createClientApi({ store, fetchImpl: async () => { throw new Error('offline'); } });
      const raw = location.origin + '/api/image?url=' + encodeURIComponent('https://cdn.example/shot.png') + '&kind=shot';
      const result = await api('/add', 'POST', { urls: [raw] });
      return result.results[0];
    })()`);
    assert.equal(rejected.error, 'Cannot save internal API URL');
    assert.ok(String(rejected.url).includes('/api/image'));
    assert.equal((await cdp.evalJs(READ_SAVED)).length, 3);

    assert.equal(cdp.consoleErrors().length, 0, JSON.stringify(cdp.consoleErrors()));
    assert.equal(cdp.networkErrors().length, 0, JSON.stringify(cdp.networkErrors()));
  } finally {
    await Promise.allSettled([
      cdp ? cdp.close() : Promise.resolve(),
      srv ? srv.close() : Promise.resolve(),
    ]);
  }
});
