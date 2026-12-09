import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { launchCdp } from './cdp.mjs';
import { createDevServer } from '../scripts/dev-server.mjs';
import { analyzePixels, hueFamily } from '../public/analyze-pixels.js';
import { normalizeCategory, normalizeUrl } from '../public/store.js';
import { buildZip, crc32, sanitizeZipPath } from '../public/zip.js';

const QUOTA_MESSAGE = 'Browser storage is full — export a backup or delete old items/snips.';

function rgba(parts) {
  let n = 0;
  for (const part of parts) n += part[3];
  const data = new Uint8Array(n * 4);
  let i = 0;
  for (const [r, g, b, count] of parts) {
    for (let k = 0; k < count; k++, i++) {
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = 255;
    }
  }
  return data;
}

function swatch(entry) {
  return { hex: entry.hex, share: entry.share, family: entry.family };
}

test('normalizeUrl matches bookmark canonicalization', () => {
  assert.deepEqual(normalizeUrl('linear.app'), {
    url: 'https://linear.app/',
    key: 'linear.app',
    host: 'linear.app',
  });
  assert.deepEqual(normalizeUrl('<linear.app>'), normalizeUrl('linear.app'));
  assert.deepEqual(normalizeUrl('https://www.example.com/Docs/?utm_source=news&b=2&a=1&fbclid=zzz&ref=tw'), {
    url: 'https://www.example.com/Docs/?a=1&b=2',
    key: 'example.com/docs?a=1&b=2',
    host: 'example.com',
  });
  assert.deepEqual(normalizeUrl('HTTP://Example.COM/Foo#section'), {
    url: 'http://example.com/Foo',
    key: 'example.com/foo',
    host: 'example.com',
  });
  assert.deepEqual(normalizeUrl('linear.app/pricing'), {
    url: 'https://linear.app/pricing',
    key: 'linear.app/pricing',
    host: 'linear.app',
  });
  assert.equal(normalizeUrl('https://example.com/docs/').key, 'example.com/docs');
  assert.equal(normalizeUrl('https://example.com/docs/').url, 'https://example.com/docs/');
  for (const bad of ['', '   ', 'not a url', 'javascript:alert(1)', 'ftp://example.com/a', 'http://localhost/', 'http://localhost:3000/', 'http://127.0.0.1/x', 'http://10.0.0.8/a', 'http://192.168.1.20/', 'http://0.0.0.0/', 'http://169.254.1.1/']) {
    assert.equal(normalizeUrl(bad), null, bad);
  }
});

test('normalizeCategory reuses singular display names', () => {
  assert.deepEqual(normalizeCategory('Logos'), { key: 'logo', display: 'Logos' });
  assert.deepEqual(normalizeCategory('logo'), { key: 'logo', display: 'Logos' });
  assert.deepEqual(normalizeCategory('buttons'), { key: 'button', display: 'Buttons' });
  assert.deepEqual(normalizeCategory('Buttons'), { key: 'button', display: 'Buttons' });
  assert.deepEqual(normalizeCategory('colors'), { key: 'colour', display: 'Colours' });
  assert.deepEqual(normalizeCategory('colours'), { key: 'colour', display: 'Colours' });
  assert.deepEqual(normalizeCategory('typography'), { key: 'typography', display: 'Typography' });
  assert.deepEqual(normalizeCategory('nav'), { key: 'navigation', display: 'Navigation' });
  assert.deepEqual(normalizeCategory('menus'), { key: 'menu', display: 'Menus' });
  assert.deepEqual(normalizeCategory('Hero'), { key: 'hero', display: 'Hero' });
  assert.deepEqual(normalizeCategory('widgets'), { key: 'widget', display: 'Widgets' });
  assert.deepEqual(normalizeCategory('glass'), { key: 'glass', display: 'Glass' });
  assert.deepEqual(normalizeCategory('categories'), { key: 'category', display: 'Categorys' });
  assert.deepEqual(normalizeCategory('big buttons'), { key: 'big button', display: 'Big Buttons' });
  assert.equal(normalizeCategory(''), null);
  assert.equal(normalizeCategory('   '), null);
  assert.equal(normalizeCategory('---'), null);
});

test('hueFamily boundaries', () => {
  assert.equal(hueFamily(14, 0.5, 0.5), 'red');
  assert.equal(hueFamily(15, 0.5, 0.5), 'orange');
  assert.equal(hueFamily(41, 0.5, 0.5), 'orange');
  assert.equal(hueFamily(42, 0.5, 0.5), 'yellow');
  assert.equal(hueFamily(67, 0.5, 0.5), 'yellow');
  assert.equal(hueFamily(68, 0.5, 0.5), 'green');
  assert.equal(hueFamily(164, 0.5, 0.5), 'green');
  assert.equal(hueFamily(165, 0.5, 0.5), 'teal');
  assert.equal(hueFamily(199, 0.5, 0.5), 'teal');
  assert.equal(hueFamily(200, 0.5, 0.5), 'blue');
  assert.equal(hueFamily(254, 0.5, 0.5), 'blue');
  assert.equal(hueFamily(255, 0.5, 0.5), 'purple');
  assert.equal(hueFamily(294, 0.5, 0.5), 'purple');
  assert.equal(hueFamily(295, 0.5, 0.5), 'pink');
  assert.equal(hueFamily(344, 0.5, 0.5), 'pink');
  assert.equal(hueFamily(345, 0.5, 0.5), 'red');
  assert.equal(hueFamily(220, 0.13, 0.5), 'neutral');
  assert.equal(hueFamily(220, 0.5, 0.07), 'neutral');
  assert.equal(hueFamily(220, 0.5, 0.97), 'neutral');
});

test('analyzePixels reads light, dark, and saturated accent buffers', () => {
  const light = analyzePixels(rgba([[255, 255, 255, 64]]));
  assert.equal(light.theme, 'light');
  assert.deepEqual(light.families, ['neutral']);
  assert.deepEqual(light.palette.map(swatch), [{ hex: '#ffffff', share: 1, family: 'neutral' }]);

  const lightObj = analyzePixels({ data: rgba([[248, 248, 248, 16]]), w: 4, h: 4 });
  assert.equal(lightObj.theme, 'light');
  assert.deepEqual(lightObj.palette.map(swatch), [{ hex: '#f8f8f8', share: 1, family: 'neutral' }]);

  const dark = analyzePixels(rgba([[8, 8, 10, 48]]));
  assert.equal(dark.theme, 'dark');
  assert.deepEqual(dark.families, ['neutral']);
  assert.deepEqual(dark.palette.map(swatch), [{ hex: '#08080a', share: 1, family: 'neutral' }]);

  const accent = analyzePixels(rgba([[245, 245, 245, 80], [255, 90, 0, 20]]));
  assert.equal(accent.theme, 'light');
  assert.deepEqual(accent.families, ['neutral', 'orange']);
  assert.deepEqual(accent.palette.map(swatch), [
    { hex: '#f5f5f5', share: 0.8, family: 'neutral' },
    { hex: '#ff5a00', share: 0.2, family: 'orange' },
  ]);
  assert.equal(accent.palette[1].accent, true);
  assert.equal(accent.palette[0].accent, false);

  const darkAccent = analyzePixels(rgba([[8, 8, 10, 90], [0, 120, 255, 10]]));
  assert.equal(darkAccent.theme, 'dark');
  assert.deepEqual(darkAccent.families, ['neutral', 'blue']);
  assert.deepEqual(darkAccent.palette.map(swatch), [
    { hex: '#08080a', share: 0.9, family: 'neutral' },
    { hex: '#0078ff', share: 0.1, family: 'blue' },
  ]);

  assert.equal(analyzePixels(null), null);
  assert.equal(analyzePixels(new Uint8Array(0)), null);
});

test('crc32 matches the ISO-HDLC check value', () => {
  assert.equal(crc32('123456789'), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('sanitizeZipPath strips traversal, slashes, and nulls', () => {
  assert.equal(sanitizeZipPath('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeZipPath('/etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeZipPath('..\\..\\windows\\system32'), 'windows/system32');
  assert.equal(sanitizeZipPath('foo/../../etc/passwd'), 'foo/etc/passwd');
  assert.equal(sanitizeZipPath('foo//bar/./baz'), 'foo/bar/baz');
  assert.equal(sanitizeZipPath('a/\0b'), 'a/b');
  assert.equal(sanitizeZipPath('café/notes.md'), 'café/notes.md');
  assert.equal(sanitizeZipPath('..'), '');
  assert.equal(sanitizeZipPath(''), '');
});

test('buildZip is a valid STORE archive with UTF-8 names', () => {
  const png = Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ));
  const when = new Date(2024, 5, 15, 8, 30, 0);
  const zip = buildZip([
    { name: 'café/notes.md', data: 'hello café\n', date: when },
    { name: 'shots/pixel.png', data: png, date: when },
    { name: '../../etc/passwd', data: 'nope', date: when },
    { name: '..', data: 'secret', date: when },
  ]);
  const dir = mkdtempSync(path.join(tmpdir(), 'dbweb-zip-'));
  const zipPath = path.join(dir, 'board.zip');
  const pngPath = path.join(dir, 'pixel.png');
  try {
    writeFileSync(zipPath, zip);
    writeFileSync(pngPath, png);
    const py = `
import sys, zipfile, pathlib
z = zipfile.ZipFile(sys.argv[1])
err = z.testzip()
assert err is None, err
names = z.namelist()
assert names == ['café/notes.md', 'shots/pixel.png', 'etc/passwd'], names
assert z.read('café/notes.md') == 'hello café\\n'.encode()
png = pathlib.Path(sys.argv[2]).read_bytes()
assert z.read('shots/pixel.png') == png
for name in names:
    assert not name.startswith('/') and not name.startswith('\\\\')
    assert '..' not in name.split('/')
info = z.getinfo('café/notes.md')
assert info.flag_bits & 0x800
assert info.compress_type == zipfile.ZIP_STORED
assert info.date_time == (2024, 6, 15, 8, 30, 0)
assert b'secret' not in pathlib.Path(sys.argv[1]).read_bytes()
print('ok')
`;
    const res = spawnSync('python3', ['-c', py, zipPath, pngPath], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${res.stderr || ''}${res.stdout || ''}`);
    assert.match(res.stdout, /ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IndexedDB store, blob URLs, quota, and analyzeImageBlob in Chromium', { timeout: 90_000 }, async () => {
  const publicDir = path.resolve('public');
  const page = path.join(publicDir, '__core_browser_test.html');
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><link rel="icon" href="/icon.svg"><title>core</title>');
  const srv = await createDevServer({ port: 0, publicDir });
  let cdp;
  try {
    cdp = await launchCdp();
    await cdp.openPage(`${srv.url}/__core_browser_test.html`);
    const report = await cdp.evalJs(`(async () => {
      const storeMod = await import('/store.js');
      const px = await import('/analyze-pixels.js');
      const fail = (msg) => { throw new Error(msg); };
      const eq = (a, b, msg) => { if (a !== b) fail(msg + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const dbName = 'design-board-web-w23-' + Date.now();
      const store = await storeMod.openStore({ dbName, indexedDBImpl: indexedDB, urlApi: URL });

      const saved = await store.addItem({ url: 'https://linear.app/', urlKey: 'linear.app', host: 'linear.app', state: 'saved', title: 'Linear' });
      const queued = await store.addItem({ url: 'https://figma.com/', urlKey: 'figma.com', host: 'figma.com', state: 'queued', title: 'Figma' });
      const discarded = await store.addItem({ url: 'https://old.example/', urlKey: 'old.example', host: 'old.example', state: 'discarded', title: 'Old' });
      if (!Number.isInteger(saved.id) || !Number.isInteger(queued.id) || !Number.isInteger(discarded.id)) fail('ids are not numbers');
      if (new Set([saved.id, queued.id, discarded.id]).size !== 3) fail('ids not unique');

      const all = await store.getAllItems();
      eq(all.length, 3, 'all items');
      eq((await store.getItemsByState('saved')).length, 1, 'saved count list');
      eq((await store.getItemsByState('queued'))[0].id, queued.id, 'queued id');
      eq((await store.getItemsByState('discarded'))[0].title, 'Old', 'discarded title');
      eq((await store.getItem(saved.id)).title, 'Linear', 'getItem');
      eq((await store.getItemByUrlKey('figma.com')).id, queued.id, 'urlKey');
      eq(await store.getItem(99999), null, 'missing item');

      const patched = await store.updateItem(saved.id, { note: 'hi', favourite: true });
      eq(patched.note, 'hi', 'patch note');
      eq(patched.favourite, true, 'patch fav');
      eq(patched.title, 'Linear', 'patch keeps title');
      eq(patched.id, saved.id, 'patch keeps id');
      const replaced = await store.putItem({ ...patched, title: 'Linear App' });
      eq(replaced.id, saved.id, 'put keeps id');
      eq((await store.getItem(saved.id)).title, 'Linear App', 'put title');

      let constraint = '';
      try { await store.addItem({ urlKey: 'linear.app', state: 'queued', title: 'dup' }); }
      catch (err) { constraint = err && err.name; }
      eq(constraint, 'ConstraintError', 'duplicate urlKey');

      const logo = await store.addSnip({ categoryKey: 'logo', category: 'Logos', itemId: saved.id, note: 'mark', palette: ['#fff'] });
      const button = await store.addSnip({ categoryKey: 'button', category: 'Buttons', itemId: queued.id, note: 'cta' });
      if (!Number.isInteger(logo.id) || !Number.isInteger(button.id) || logo.id === button.id) fail('snip ids');
      eq((await store.updateSnip(logo.id, { note: 'wordmark' })).note, 'wordmark', 'snip patch');
      const renamed = await store.renameSnipCategory('logo', 'Wordmarks');
      eq(renamed.key, 'wordmark', 'rename key');
      eq(renamed.display, 'Wordmarks', 'rename display');
      eq(renamed.count, 1, 'rename count');
      const renamedSnip = await store.getSnip(logo.id);
      eq(renamedSnip.categoryKey, 'wordmark', 'snip key');
      eq(renamedSnip.category, 'Wordmarks', 'snip display');
      eq(renamedSnip.itemId, saved.id, 'snip item');
      eq((await store.getSnip(button.id)).categoryKey, 'button', 'other snip');
      eq((await store.getAllSnips()).length, 2, 'all snips');

      await store.putSkill({ slug: 'style-quiet', displayName: 'Quiet', skillMd: '# skill' });
      eq((await store.getSkill('style-quiet')).displayName, 'Quiet', 'skill');
      eq((await store.getAllSkills()).length, 1, 'skills');
      eq(await store.getSkill('missing'), null, 'missing skill');
      await store.setMeta('theme', 'dark');
      await store.setMeta('flag', false);
      eq(await store.getMeta('theme', 'light'), 'dark', 'meta');
      eq(await store.getMeta('flag', true), false, 'meta false');
      eq(await store.getMeta('missing', 7), 7, 'meta fallback');

      let counts = await store.counts();
      eq(counts.saved, 1, 'c saved');
      eq(counts.queued, 1, 'c queued');
      eq(counts.discarded, 1, 'c discarded');
      eq(counts.snips, 2, 'c snips');
      eq(counts.skills, 1, 'c skills');

      const blob1 = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
      const put1 = await store.putBlob('shot:1', blob1);
      eq(put1.rev, 1, 'rev1');
      eq(put1.size, 4, 'size1');
      eq(put1.type, 'image/png', 'type1');
      eq(put1.key, 'shot:1', 'key1');
      const url1 = await store.getBlobUrl('shot:1');
      const url1b = await store.getBlobUrl('shot:1');
      eq(url1, url1b, 'stable blob url');
      if (!String(url1).startsWith('blob:')) fail('not a blob url ' + url1);
      const fetched = await fetch(url1);
      eq((await fetched.arrayBuffer()).byteLength, 4, 'blob fetch');
      const storedBlob = await store.getBlob('shot:1');
      eq(storedBlob.size, 4, 'getBlob size');
      eq(storedBlob.type, 'image/png', 'getBlob type');

      const blob2 = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/webp' });
      const put2 = await store.putBlob('shot:1', blob2);
      eq(put2.rev, 2, 'rev2');
      eq(put2.size, 3, 'size2');
      eq(put2.type, 'image/webp', 'type2');
      const url2 = await store.getBlobUrl('shot:1');
      const url2b = await store.getBlobUrl('shot:1');
      eq(url2, url2b, 'stable replaced url');
      if (url2 === url1) fail('replacement reused blob url');
      if (!String(url2).startsWith('blob:')) fail('replacement not blob');
      eq((await store.getBlob('shot:1')).size, 3, 'replaced blob');

      await store.deleteBlob('shot:1');
      eq(await store.getBlob('shot:1'), null, 'deleted blob');
      eq(await store.getBlobUrl('shot:1'), null, 'deleted blob url');

      const side = new Blob([new Uint8Array([7])], { type: 'application/octet-stream' });
      await store.putBlob('side', side);
      const sideUrl = await store.getBlobUrl('side');
      store.revokeBlobUrl('side');
      const sideUrl2 = await store.getBlobUrl('side');
      if (!sideUrl || sideUrl === sideUrl2) fail('revokeBlobUrl did not mint a new url');
      store.revokeAllBlobUrls();
      const sideUrl3 = await store.getBlobUrl('side');
      if (sideUrl3 === sideUrl2) fail('revokeAllBlobUrls kept the url');
      await store.deleteBlob('side');

      await store.deleteSnip(button.id);
      await store.deleteSkill('style-quiet');
      await store.deleteItem(discarded.id);
      counts = await store.counts();
      eq(counts.snips, 1, 'snips after delete');
      eq(counts.skills, 0, 'skills after delete');
      eq(counts.discarded, 0, 'discarded after delete');
      eq(await store.getSnip(button.id), null, 'deleted snip');
      eq(await store.getItem(discarded.id), null, 'deleted item');

      const savedId = saved.id;
      store.close();
      const reopened = await storeMod.openStore({ dbName, indexedDBImpl: indexedDB, urlApi: URL });
      eq((await reopened.getItem(savedId)).title, 'Linear App', 'persisted');
      eq((await reopened.getAllSnips()).length, 1, 'persisted snip');
      eq(await reopened.getMeta('theme', null), 'dark', 'persisted meta');

      const raw = await new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const names = [...raw.objectStoreNames].sort();
      if (names.join() !== 'blobs,items,meta,skills,snips') fail('stores ' + names.join());
      const tx = raw.transaction(['items', 'snips', 'skills', 'blobs', 'meta'], 'readonly');
      const items = tx.objectStore('items');
      eq(items.keyPath, 'id', 'items key');
      eq(items.autoIncrement, true, 'items auto');
      eq(items.index('urlKey').unique, true, 'urlKey unique');
      if (![...items.indexNames].includes('state') || ![...items.indexNames].includes('urlKey')) fail('item indexes');
      const snips = tx.objectStore('snips');
      eq(snips.keyPath, 'id', 'snips key');
      eq(snips.autoIncrement, true, 'snips auto');
      if (![...snips.indexNames].includes('categoryKey') || ![...snips.indexNames].includes('itemId')) fail('snip indexes');
      eq(tx.objectStore('skills').keyPath, 'slug', 'skills key');
      eq(tx.objectStore('blobs').keyPath, 'key', 'blobs key');
      eq(tx.objectStore('meta').keyPath, 'k', 'meta key');
      raw.close();

      const origAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function () {
        throw new DOMException('quota', 'QuotaExceededError');
      };
      let quotaCode = '';
      let quotaMessage = '';
      try {
        await reopened.addItem({ urlKey: 'quota-a', state: 'saved', title: 'q' });
      } catch (err) {
        quotaCode = err && err.code;
        quotaMessage = err && err.message;
      } finally {
        IDBObjectStore.prototype.add = origAdd;
      }
      eq(quotaCode, 'EQUOTA', 'quota code');
      eq(quotaMessage, ${JSON.stringify(QUOTA_MESSAGE)}, 'quota message');

      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function () {
        const err = new Error('full');
        err.code = DOMException.QUOTA_EXCEEDED_ERR;
        throw err;
      };
      let legacyCode = '';
      try {
        await reopened.setMeta('overflow', 1);
      } catch (err) {
        legacyCode = err && err.code;
      } finally {
        IDBObjectStore.prototype.put = origPut;
      }
      eq(legacyCode, 'EQUOTA', 'legacy quota code');
      eq(await reopened.getMeta('overflow', null), null, 'quota did not write');

      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 40;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#111111';
      ctx.fillRect(0, 0, 120, 40);
      ctx.fillStyle = '#e10600';
      ctx.fillRect(0, 0, 36, 40);
      const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const analyzed = await px.analyzeImageBlob(image);
      reopened.close();
      return {
        theme: analyzed.theme,
        families: analyzed.families,
        palette: analyzed.palette.map((p) => ({ hex: p.hex, share: p.share, family: p.family })),
      };
    })()`);

    assert.equal(report.theme, 'dark');
    assert.deepEqual(report.families, ['neutral', 'red']);
    assert.deepEqual(report.palette, [
      { hex: '#111111', share: 0.7, family: 'neutral' },
      { hex: '#e10600', share: 0.3, family: 'red' },
    ]);
    assert.deepEqual(cdp.consoleErrors(), []);
  } finally {
    rmSync(page, { force: true });
    if (cdp) await cdp.close();
    await srv.close();
  }
});
