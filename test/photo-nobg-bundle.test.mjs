import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { launchCdp } from './cdp.mjs';
import { createDevServer } from '../scripts/dev-server.mjs';

test('photo-nobg bundle imports offline in Chromium', { timeout: 60_000 }, async () => {
  const publicDir = path.resolve('public');
  const page = path.join(publicDir, '__nobg_import_test.html');
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><link rel="icon" href="/icon.svg"><script type="module">
    window.__external = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = String(input && input.url ? input.url : input);
      if (!url.startsWith(location.origin)) window.__external.push(url);
      return origFetch(input, init);
    };
    try {
      const mod = await import('/vendor/photo-nobg.bundle.js');
      window.__type = typeof mod.removePhotoBackground;
    } catch (err) {
      window.__err = String(err && (err.stack || err.message) || err);
    }
    window.__done = true;
  </script>`);
  const srv = await createDevServer({ port: 0, publicDir });
  let cdp;
  try {
    cdp = await launchCdp();
    const blocked = [];
    cdp.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqUrl = msg.params.request.url || '';
      const local = reqUrl.startsWith(srv.url) || reqUrl.startsWith('data:') || reqUrl.startsWith('about:') || reqUrl.startsWith('blob:') || reqUrl.startsWith('devtools:');
      if (!local) blocked.push(reqUrl);
      const requestId = msg.params.requestId;
      if (local) cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
      else cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await cdp.openPage(`${srv.url}/__nobg_import_test.html`);
    await cdp.waitFor('window.__done === true', 20000);
    const err = await cdp.evalJs('window.__err || ""');
    const type = await cdp.evalJs('window.__type || ""');
    const external = await cdp.evalJs('window.__external || []');
    assert.equal(err, '');
    assert.equal(type, 'function');
    assert.deepEqual(external, []);
    assert.deepEqual(blocked, []);
    const errors = cdp.consoleErrors();
    assert.equal(errors.filter((line) => /import\.meta\.url/i.test(line)).length, 0);
    assert.deepEqual(errors, []);
  } finally {
    rmSync(page, { force: true });
    if (cdp) await cdp.close();
    await srv.close();
  }
});
