// Un-mockable Live Outcome Gate. Run against a deployed site:
//   node scripts/live-check.mjs https://<project>.vercel.app [--test-url https://github.com]

import { launchCdp } from '../test/cdp.mjs';

const PAGE_HOOK = `(() => {
  if (window.__dbHook) return;
  window.__dbHook = true;
  window.__downloads = [];
  window.__unhandled = [];
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    window.__unhandled.push(reason && (reason.message || reason.stack) ? String(reason.message || reason.stack) : String(reason));
  });
  const orig = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    try {
      const href = String(this.href || '');
      const name = String(this.download || '');
      if (name && href.startsWith('blob:')) {
        window.__downloads.push(fetch(href).then((res) => res.arrayBuffer()).then((buf) => {
          const bytes = new Uint8Array(buf);
          let binary = '';
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          return { name, base64: btoa(binary) };
        }));
      }
    } catch { /* the click still proceeds */ }
    return orig.apply(this, arguments);
  };
})();`;

function usage() {
  console.error('usage: node scripts/live-check.mjs <deployed-vercel-url> [--test-url https://github.com]');
  process.exitCode = 2;
}

function parseArgs(argv) {
  if (!argv.length || argv[0].startsWith('-')) return null;
  let deployed;
  try { deployed = new URL(argv[0]); } catch { return null; }
  if (deployed.protocol !== 'http:' && deployed.protocol !== 'https:') return null;
  let testUrl = 'https://github.com';
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--test-url') {
      testUrl = argv[++i];
      if (!testUrl) return null;
    } else return null;
  }
  try {
    const parsed = new URL(testUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch { return null; }
  return { pageUrl: deployed.origin, testUrl };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostOf(url) {
  return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function validEntry(item) {
  return !!item && typeof item === 'object'
    && isHttpUrl(item.url)
    && typeof item.urlKey === 'string' && item.urlKey.length > 0
    && typeof item.host === 'string' && item.host.length > 0
    && isHttpUrl(item.shotUrl);
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, data };
}

function cdpText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString();
  return String(data ?? '');
}

let pageToken = 0;

async function armDocument(cdp) {
  pageToken += 1;
  const token = `live${pageToken}`;
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__pageToken = ${JSON.stringify(token)};`,
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  return token;
}

async function open(cdp, url, timeoutMs = 45000) {
  const token = await armDocument(cdp);
  const nav = await cdp.send('Page.navigate', { url });
  if (nav.errorText) throw new Error(nav.errorText);
  await until(cdp, `window.__pageToken === ${JSON.stringify(token)} && document.readyState === 'complete'`, timeoutMs, 'load');
}

async function reload(cdp, timeoutMs = 45000) {
  const token = await armDocument(cdp);
  await cdp.send('Page.reload', { ignoreCache: true });
  await until(cdp, `window.__pageToken === ${JSON.stringify(token)} && document.readyState === 'complete'`, timeoutMs, 'reload');
}

async function prepare(cdp) {
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HOOK });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send('Network.enable');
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
    await sleep(150);
  }
  throw new Error(`timeout: ${label}${last != null ? ` (${last})` : ''}`);
}

async function drag(cdp, x1, y1, x2, y2) {
  const move = (type, x, y, buttons) => cdp.send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons, clickCount: 1,
  });
  await move('mousePressed', x1, y1, 1);
  for (let i = 1; i <= 6; i++) {
    await move('mouseMoved', x1 + (x2 - x1) * i / 6, y1 + (y2 - y1) * i / 6, 1);
  }
  await move('mouseReleased', x2, y2, 0);
}

function trackEnrich(cdp, bag) {
  const pending = new Set();
  cdp.ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(cdpText(ev.data)); } catch { return; }
    if (msg.method === 'Network.responseReceived' && String(msg.params?.response?.url || '').includes('/api/enrich')) {
      pending.add(msg.params.requestId);
    } else if (msg.method === 'Network.loadingFinished' && pending.has(msg.params?.requestId)) {
      const requestId = msg.params.requestId;
      pending.delete(requestId);
      cdp.send('Network.getResponseBody', { requestId }).then((body) => {
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        try { bag.push(JSON.parse(text)); } catch { bag.push(null); }
      }).catch(() => {});
    }
  });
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
    if (method !== 0) throw new Error(`zip entry ${name} is compressed`);
    files.set(name, bytes.slice(start, start + size));
    offset = start + size;
  }
  if (!files.size) throw new Error('zip has no entries');
  return files;
}

function lineCount(text) {
  const parts = String(text).split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    usage();
    return;
  }
  const { pageUrl, testUrl } = args;
  const host = hostOf(testUrl);
  const results = [];
  let cdpA;
  let cdpB;
  const enrichBodies = [];

  async function check(title, fn) {
    const n = results.length + 1;
    try {
      const detail = await fn();
      results.push({ n, title, ok: true });
      console.log(`PASS  ${n}. ${title}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      const detail = err?.message || String(err);
      results.push({ n, title, ok: false, detail });
      console.log(`FAIL  ${n}. ${title} — ${detail}`);
    }
  }

  console.log('Live Outcome Gate');
  console.log(`site: ${pageUrl}`);
  console.log(`test url: ${testUrl}`);

  try {
    await check('Discover feed and Screenshot cards', async () => {
      const [file, api] = await Promise.all([
        getJson(new URL('/discover-feed.json', pageUrl)),
        getJson(new URL('/api/discover', pageUrl)),
      ]);
      if (file.status !== 200 || !file.data || !Array.isArray(file.data.items)) {
        throw new Error(`/discover-feed.json HTTP ${file.status}`);
      }
      if (api.status !== 200 || !api.data || !Array.isArray(api.data.items)) {
        throw new Error(`/api/discover HTTP ${api.status}`);
      }
      const fileCount = file.data.items.filter(validEntry).length;
      const apiCount = api.data.items.filter(validEntry).length;
      if (fileCount < 10) throw new Error(`/discover-feed.json has ${fileCount} valid entries`);
      if (apiCount < 10) throw new Error(`/api/discover has ${apiCount} valid entries`);
      cdpA = await launchCdp({ offline: false });
      trackEnrich(cdpA, enrichBodies);
      await prepare(cdpA);
      await open(cdpA, pageUrl);
      await cdpA.evalJs(`document.querySelector('[data-tab="discover"]').click()`);
      await until(cdpA, `(() => {
        const img = document.querySelector('#deck .dcard.front .shotfull img');
        return !!(img && img.complete && img.naturalWidth > 0);
      })()`, 40000, 'discover screenshot');
      if (await cdpA.evalJs(`document.querySelector('#modeseg')`)) throw new Error('#modeseg is present');
      if (await cdpA.evalJs(`document.querySelector('#nobg-gpu')`)) throw new Error('#nobg-gpu is present');
      const errors = cdpA.consoleErrors();
      if (errors.length) throw new Error(`console errors: ${errors.join(' | ')}`);
      return `${fileCount} feed entries, ${apiCount} api entries, screenshot loaded`;
    });

    await check('Paste, enrich, and reload persistence', async () => {
      if (!cdpA) throw new Error('profile A is not open');
      await cdpA.evalJs(`document.querySelector('[data-tab="saved"]').click()`);
      await until(cdpA, `document.querySelector('#view-saved').hidden === false`, 10000, 'saved tab');
      await cdpA.evalJs(`(() => {
        document.querySelector('#paste').value = ${JSON.stringify(testUrl)};
        document.querySelector('#paste-form').requestSubmit();
        return true;
      })()`);
      const shot = await (async () => {
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          const found = enrichBodies.find((body) => body && (body.shotSource || body.enrich));
          if (found) return found;
          await sleep(200);
        }
        throw new Error('no /api/enrich response');
      })();
      console.log(`      shotSource=${shot.shotSource || 'missing'} enrich=${shot.enrich || 'missing'}`);
      await until(cdpA, `(() => {
        const card = [...document.querySelectorAll('#grid .card')].find((el) => (el.querySelector('.host')?.textContent || '') === ${JSON.stringify(host)});
        const img = card && card.querySelector('.shot img');
        if (!img || !(img.naturalWidth > 0) || card.querySelectorAll('.strip i').length < 1) return null;
        return true;
      })()`, 60000, 'screenshot and palette');
      await reload(cdpA);
      await until(cdpA, `(() => {
        const card = [...document.querySelectorAll('#grid .card')].find((el) => (el.querySelector('.host')?.textContent || '') === ${JSON.stringify(host)});
        const img = card && card.querySelector('.shot img');
        return !!(img && img.complete && img.naturalWidth > 0);
      })()`, 30000, 'reloaded screenshot');
      return `shotSource=${shot.shotSource || 'missing'}`;
    });

    await check('Per-visitor browser isolation', async () => {
      cdpB = await launchCdp({ offline: false });
      await prepare(cdpB);
      await open(cdpB, pageUrl);
      await until(cdpB, `document.querySelector('#empty') && document.querySelector('#empty').hidden === false && document.querySelector('#n-saved').textContent === '0' && document.querySelectorAll('#grid .card').length === 0`, 30000, 'empty saved tab');
      const errors = cdpB.consoleErrors();
      if (errors.length) throw new Error(`console errors: ${errors.join(' | ')}`);
      return 'profile B saved count is 0';
    });

    await check('Screenshot snip, flat removal, and reload', async () => {
      if (!cdpA) throw new Error('profile A is not open');
      await cdpA.evalJs(`(() => {
        const card = [...document.querySelectorAll('#grid .card')].find((el) => (el.querySelector('.host')?.textContent || '') === ${JSON.stringify(host)});
        if (!card) return false;
        card.querySelector('[data-act="details"]').click();
        return true;
      })()`);
      await until(cdpA, `document.querySelector('#drawer [data-a="shot"]')`, 10000, 'drawer');
      await cdpA.evalJs(`document.querySelector('#drawer [data-a="shot"]').click()`);
      await until(cdpA, `(() => {
        const img = document.querySelector('.live-body .shotfull img.shot-overlay-img');
        return !!(img && img.complete && img.naturalWidth > 0);
      })()`, 20000, 'overlay');
      await cdpA.evalJs(`document.querySelector('#btn-live-snip').click()`);
      await until(cdpA, `document.querySelector('#snip-layer')`, 8000, 'snip layer');
      const box = await cdpA.evalJs(`(() => {
        const img = document.querySelector('.shot-overlay-img');
        const r = img.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      })()`);
      if (!box || box.w < 8 || box.h < 8) throw new Error('overlay image has no box');
      await drag(
        cdpA,
        box.x + 12,
        box.y + 12,
        Math.min(box.x + box.w - 8, box.x + 220),
        Math.min(box.y + box.h - 8, box.y + 140),
      );
      await until(cdpA, `document.querySelector('#snip-save') && document.querySelector('#snip-save').hidden === false`, 8000, 'snip save');
      await cdpA.evalJs(`(() => {
        document.querySelector('#snip-cat').value = 'Logo';
        document.querySelector('#snip-save').requestSubmit();
        return true;
      })()`);
      await until(cdpA, `document.querySelector('#snip-save.post-save')`, 15000, 'snip saved');
      await cdpA.evalJs(`document.querySelector('#snip-save.post-save [data-bg="removed"]').click()`);
      const cutout = await until(cdpA, `(() => {
        const img = document.querySelector('#snip-save.post-save .post-preview img');
        const removed = document.querySelector('#snip-save.post-save [data-bg="removed"]');
        if (!img || !removed || !removed.classList.contains('on')) return null;
        if (!img.src.startsWith('blob:') || img.src.includes('?t=') || !(img.naturalWidth > 0)) return null;
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let transparent = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] < 128) transparent++;
        if (transparent < 1) return null;
        return { transparent, w: canvas.width };
      })()`, 20000, 'flat cutout');
      await reload(cdpA);
      await cdpA.evalJs(`document.querySelector('[data-tab="snips"]').click()`);
      await until(cdpA, `(() => {
        const img = document.querySelector('#snip-groups .snip-card img');
        if (!img || !img.complete || !(img.naturalWidth > 0)) return null;
        if (!img.src.startsWith('blob:') || img.src.includes('?t=')) return null;
        return document.querySelector('#snip-groups h2')?.textContent || true;
      })()`, 20000, 'snip persisted');
      return `cutout ${cutout.w}px, ${cutout.transparent} transparent pixels`;
    });

    await check('Deterministic style skill and .zip download', async () => {
      if (!cdpA) throw new Error('profile A is not open');
      await cdpA.evalJs(`document.querySelector('[data-tab="saved"]').click()`);
      await until(cdpA, `(() => {
        const card = [...document.querySelectorAll('#grid .card')].find((el) => (el.querySelector('.host')?.textContent || '') === ${JSON.stringify(host)});
        return !!card;
      })()`, 20000, 'saved site');
      await cdpA.evalJs(`(() => {
        document.querySelector('#btn-select-skill').click();
        const card = [...document.querySelectorAll('#grid .card')].find((el) => (el.querySelector('.host')?.textContent || '') === ${JSON.stringify(host)});
        card.querySelector('[data-act="select"]').click();
        return true;
      })()`);
      await until(cdpA, `document.querySelector('#btn-create-skill') && document.querySelector('#btn-create-skill').disabled === false`, 10000, 'create skill');
      await cdpA.evalJs(`document.querySelector('#btn-create-skill').click()`);
      await until(cdpA, `document.querySelector('#skill-modal')?.dataset.view === 'done'`, 20000, 'skill preview');
      const skillMd = await cdpA.evalJs(`document.querySelector('#skill-modal .skill-md')?.textContent || ''`);
      const lines = lineCount(skillMd);
      if (!(lines < 500)) throw new Error(`SKILL.md is ${lines} lines`);
      if (!skillMd.includes('disable-model-invocation: true')) throw new Error('missing disable-model-invocation');
      if (/https?:\/\//i.test(skillMd)) throw new Error('SKILL.md contains a URL');
      const before = await cdpA.evalJs('window.__downloads.length');
      await cdpA.evalJs(`document.querySelector('#skill-modal .skill-download').click()`);
      await until(cdpA, `window.__downloads.length > ${before}`, 10000, 'skill zip');
      const file = await cdpA.evalJs(`window.__downloads[${before}]`);
      if (!String(file.name || '').endsWith('.zip')) throw new Error(`unexpected download ${file.name}`);
      const files = readStoredZip(file.base64);
      const entry = [...files.keys()].find((name) => name.endsWith('SKILL.md'));
      if (!entry) throw new Error(`zip missing SKILL.md (${[...files.keys()].join(', ')})`);
      const zipped = files.get(entry).toString('utf8');
      if (!zipped.includes('disable-model-invocation: true')) throw new Error('zipped SKILL.md is missing the frontmatter flag');
      return `${file.name}, ${lines} lines`;
    });

    await check('Open-proxy and SSRF blocks', async () => {
      const origin = new URL(pageUrl).origin;
      const bare = new URL('/api/image', pageUrl);
      bare.searchParams.set('url', 'https://example.com/test.png');
      const blocked = await fetch(bare, { signal: AbortSignal.timeout(20000) });
      if (blocked.status !== 403) throw new Error(`headerless /api/image returned ${blocked.status}`);
      const loop = new URL('/api/image', pageUrl);
      loop.searchParams.set('url', 'http://127.0.0.1/');
      const ssrfImage = await fetch(loop, {
        headers: { 'x-board': '1', Origin: origin },
        signal: AbortSignal.timeout(20000),
      });
      if (ssrfImage.status !== 400) throw new Error(`same-origin /api/image loopback returned ${ssrfImage.status}`);
      const ssrfEnrich = await fetch(new URL('/api/enrich', pageUrl), {
        method: 'POST',
        headers: { 'x-board': '1', Origin: origin, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1/' }),
        signal: AbortSignal.timeout(20000),
      });
      if (ssrfEnrich.status !== 400) throw new Error(`same-origin /api/enrich loopback returned ${ssrfEnrich.status}`);
      return 'image 403 without headers, image 400 and enrich 400 for 127.0.0.1';
    });
  } finally {
    if (cdpA) await cdpA.close().catch(() => {});
    if (cdpB) await cdpB.close().catch(() => {});
  }

  const passed = results.filter((item) => item.ok).length;
  const total = 7;
  const summaryOk = results.length === 6 && passed === 6;
  results.push({ n: 7, title: 'Summary', ok: summaryOk });
  console.log('---');
  for (const item of results) {
    if (item.n === 7) continue;
    console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.n}. ${item.title}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log(`${summaryOk ? 'PASS' : 'FAIL'}  7. Summary — ${passed}/${results.length - 1} checks passed`);
  if (!summaryOk) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exitCode = 1;
});
