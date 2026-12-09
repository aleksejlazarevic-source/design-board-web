const TRACK = /^(utm_.*|fbclid|gclid|ref|ref_src|via|mc_cid|mc_eid|source|_hsenc|_hsmi)$/i;

const CAT_DISPLAY = {
  logo: 'Logos', logos: 'Logos',
  button: 'Buttons', buttons: 'Buttons', btn: 'Buttons',
  icon: 'Icons', icons: 'Icons',
  heading: 'Headings', headings: 'Headings',
  header: 'Headers', headers: 'Headers',
  font: 'Fonts', fonts: 'Fonts', typeface: 'Typefaces', typefaces: 'Typefaces', typography: 'Typography',
  colour: 'Colours', colours: 'Colours', color: 'Colours', colors: 'Colours', palette: 'Palettes', palettes: 'Palettes',
  illustration: 'Illustrations', illustrations: 'Illustrations',
  footer: 'Footers', footers: 'Footers',
  nav: 'Navigation', navbar: 'Navigation', navigation: 'Navigation', menu: 'Menus', menus: 'Menus',
  card: 'Cards', cards: 'Cards',
  form: 'Forms', forms: 'Forms',
  hero: 'Hero',
  layout: 'Layouts', layouts: 'Layouts',
  background: 'Backgrounds', backgrounds: 'Backgrounds',
  pattern: 'Patterns', patterns: 'Patterns',
  animation: 'Animations', animations: 'Animations',
  wordmark: 'Wordmarks', wordmarks: 'Wordmarks',
  favicon: 'Favicons', favicons: 'Favicons',
  screenshot: 'Screenshots', screenshots: 'Screenshots',
};

const CAT_KEY = {
  Logos: 'logo', Buttons: 'button', Icons: 'icon', Headings: 'heading', Headers: 'header',
  Fonts: 'font', Typefaces: 'typeface', Typography: 'typography', Colours: 'colour', Palettes: 'palette',
  Illustrations: 'illustration', Footers: 'footer', Navigation: 'navigation', Menus: 'menu',
  Cards: 'card', Forms: 'form', Hero: 'hero', Layouts: 'layout', Backgrounds: 'background',
  Patterns: 'pattern', Animations: 'animation', Wordmarks: 'wordmark', Favicons: 'favicon',
  Screenshots: 'screenshot',
};

const UNCOUNTABLE = new Set(['typography', 'navigation', 'hero', 'ui', 'ux', 'css']);

const QUOTA_MESSAGE = 'Browser storage is full — export a backup or delete old items/snips.';

function titleCase(s) {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

function singularize(s) {
  if (UNCOUNTABLE.has(s)) return s;
  if (s.endsWith('ies') && s.length > 4) return s.slice(0, -3) + 'y';
  if (s.endsWith('sses')) return s.slice(0, -2);
  if (s.endsWith('s') && !s.endsWith('ss') && s.length > 3) return s.slice(0, -1);
  return s;
}

function defaultDisplay(key) {
  if (CAT_DISPLAY[key]) return CAT_DISPLAY[key];
  if (UNCOUNTABLE.has(key)) return titleCase(key);
  if (/s$/.test(key)) return titleCase(key);
  return titleCase(key) + 's';
}

export function normalizeUrl(input) {
  const URLImpl = globalThis.URL;
  let s = String(input || '').trim().replace(/^<|>$/g, '');
  if (!s || /\s/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^localhost:\d+/.test(s)) return null;
    s = 'https://' + s;
  }
  let u;
  try { u = new URLImpl(s); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (!u.hostname.includes('.') || /^(127\.|10\.|192\.168\.|0\.0\.0\.0|169\.254\.)/.test(u.hostname) || u.hostname === 'localhost') return null;
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACK.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '') || '';
  const q = u.searchParams.toString();
  const key = host + path.toLowerCase() + (q ? '?' + q : '');
  let clean = u.toString();
  if (clean.endsWith('/') && path === '') clean = clean.slice(0, -1) + '/';
  return { url: clean, key, host };
}

export function normalizeCategory(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const slug = raw.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!slug) return null;
  const compact = slug.replace(/\s+/g, '');
  const key = CAT_DISPLAY[compact] ? CAT_KEY[CAT_DISPLAY[compact]] : singularize(slug);
  return { key, display: CAT_DISPLAY[compact] || defaultDisplay(key) };
}

function isQuotaError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'QuotaExceededError') return true;
  try {
    if (typeof DOMException !== 'undefined' && err.code === DOMException.QUOTA_EXCEEDED_ERR) return true;
  } catch { /* DOMException is missing */ }
  return false;
}

function quotaError() {
  return Object.assign(new Error(QUOTA_MESSAGE), { code: 'EQUOTA' });
}

function mapQuota(err) {
  if (isQuotaError(err)) return quotaError();
  return err;
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = (event) => {
      event?.preventDefault?.();
      reject(request.error);
    };
  });
}

function rejectRequest(reject) {
  return (event) => {
    event?.preventDefault?.();
    reject(event?.target?.error || event);
  };
}

function runRead(db, names, fn) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(names, 'readonly'); }
    catch (err) { reject(mapQuota(err)); return; }
    try {
      Promise.resolve(fn(tx)).then(resolve, (err) => reject(mapQuota(err)));
    } catch (err) {
      reject(mapQuota(err));
    }
  });
}

function runWrite(db, names, fn) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(names, 'readwrite'); }
    catch (err) { reject(mapQuota(err)); return; }
    let result;
    let fnDone = false;
    let txDone = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { tx.abort(); } catch { /* already aborted or inactive */ }
      reject(mapQuota(err || tx.error || new Error('transaction aborted')));
    };
    const maybe = () => {
      if (settled || !fnDone || !txDone) return;
      settled = true;
      resolve(result);
    };
    tx.oncomplete = () => { txDone = true; maybe(); };
    tx.onabort = () => fail(tx.error || new Error('transaction aborted'));
    try {
      Promise.resolve(fn(tx)).then(
        (value) => { result = value; fnDone = true; maybe(); },
        (err) => fail(err),
      );
    } catch (err) {
      fail(err);
    }
  });
}

function copyRecord(value) {
  if (!value || typeof value !== 'object') throw new TypeError('record required');
  return { ...value };
}

function withoutAutoId(value) {
  const copy = copyRecord(value);
  if (copy.id == null || copy.id === '') delete copy.id;
  return copy;
}

function upgrade(database) {
  if (!database.objectStoreNames.contains('items')) {
    const items = database.createObjectStore('items', { keyPath: 'id', autoIncrement: true });
    items.createIndex('urlKey', 'urlKey', { unique: true });
    items.createIndex('state', 'state');
  }
  if (!database.objectStoreNames.contains('snips')) {
    const snips = database.createObjectStore('snips', { keyPath: 'id', autoIncrement: true });
    snips.createIndex('categoryKey', 'categoryKey');
    snips.createIndex('itemId', 'itemId');
  }
  if (!database.objectStoreNames.contains('skills')) {
    database.createObjectStore('skills', { keyPath: 'slug' });
  }
  if (!database.objectStoreNames.contains('blobs')) {
    database.createObjectStore('blobs', { keyPath: 'key' });
  }
  if (!database.objectStoreNames.contains('meta')) {
    database.createObjectStore('meta', { keyPath: 'k' });
  }
}

function createApi(db, urlApi) {
  const urls = new Map();

  function dropUrl(key) {
    const cached = urls.get(key);
    if (cached?.url) {
      try { urlApi.revokeObjectURL(cached.url); } catch { /* already revoked */ }
    }
    urls.delete(key);
  }

  function revokeBlobUrl(key) {
    dropUrl(key);
  }

  function revokeAllBlobUrls() {
    for (const key of [...urls.keys()]) dropUrl(key);
  }

  function getAllItems() {
    return runRead(db, ['items'], (tx) => idbRequest(tx.objectStore('items').getAll()));
  }

  function getItemsByState(state) {
    return runRead(db, ['items'], (tx) => idbRequest(tx.objectStore('items').index('state').getAll(state)));
  }

  function getItem(id) {
    return runRead(db, ['items'], (tx) => idbRequest(tx.objectStore('items').get(id)).then((row) => row || null));
  }

  function getItemByUrlKey(urlKey) {
    return runRead(db, ['items'], (tx) => idbRequest(tx.objectStore('items').index('urlKey').get(urlKey)).then((row) => row || null));
  }

  function addItem(item) {
    const copy = withoutAutoId(item);
    return runWrite(db, ['items'], (tx) => idbRequest(tx.objectStore('items').add(copy)).then((id) => ({ ...copy, id })));
  }

  function putItem(item) {
    const copy = copyRecord(item);
    if (copy.id == null || copy.id === '') delete copy.id;
    return runWrite(db, ['items'], (tx) => idbRequest(tx.objectStore('items').put(copy)).then((id) => ({ ...copy, id })));
  }

  function updateItem(id, patch) {
    return runWrite(db, ['items'], (tx) => new Promise((resolve, reject) => {
      const store = tx.objectStore('items');
      const getReq = store.get(id);
      getReq.onerror = rejectRequest(reject);
      getReq.onsuccess = () => {
        const cur = getReq.result;
        if (!cur) { resolve(null); return; }
        const next = { ...cur, ...(patch || {}), id: cur.id };
        const putReq = store.put(next);
        putReq.onerror = rejectRequest(reject);
        putReq.onsuccess = () => resolve(next);
      };
    }));
  }

  function deleteItem(id) {
    return runWrite(db, ['items'], (tx) => idbRequest(tx.objectStore('items').delete(id)).then(() => true));
  }

  function getAllSnips() {
    return runRead(db, ['snips'], (tx) => idbRequest(tx.objectStore('snips').getAll()));
  }

  function getSnip(id) {
    return runRead(db, ['snips'], (tx) => idbRequest(tx.objectStore('snips').get(id)).then((row) => row || null));
  }

  function addSnip(snip) {
    const copy = withoutAutoId(snip);
    return runWrite(db, ['snips'], (tx) => idbRequest(tx.objectStore('snips').add(copy)).then((id) => ({ ...copy, id })));
  }

  function updateSnip(id, patch) {
    return runWrite(db, ['snips'], (tx) => new Promise((resolve, reject) => {
      const store = tx.objectStore('snips');
      const getReq = store.get(id);
      getReq.onerror = rejectRequest(reject);
      getReq.onsuccess = () => {
        const cur = getReq.result;
        if (!cur) { resolve(null); return; }
        const next = { ...cur, ...(patch || {}), id: cur.id };
        const putReq = store.put(next);
        putReq.onerror = rejectRequest(reject);
        putReq.onsuccess = () => resolve(next);
      };
    }));
  }

  function deleteSnip(id) {
    return runWrite(db, ['snips'], (tx) => idbRequest(tx.objectStore('snips').delete(id)).then(() => true));
  }

  function renameSnipCategory(fromKey, display) {
    const cat = normalizeCategory(display);
    if (!cat || !String(fromKey || '')) return Promise.reject(new Error('bad category'));
    return runWrite(db, ['snips'], (tx) => new Promise((resolve, reject) => {
      const store = tx.objectStore('snips');
      const index = store.index('categoryKey');
      const existReq = index.get(cat.key);
      existReq.onerror = rejectRequest(reject);
      existReq.onsuccess = () => {
        const label = existReq.result ? existReq.result.category : cat.display;
        const allReq = index.getAll(fromKey);
        allReq.onerror = rejectRequest(reject);
        allReq.onsuccess = () => {
          const rows = allReq.result || [];
          if (!rows.length) { resolve({ key: cat.key, display: label, count: 0 }); return; }
          let pending = rows.length;
          let failed = false;
          for (const row of rows) {
            row.categoryKey = cat.key;
            row.category = label;
            const putReq = store.put(row);
            putReq.onerror = (event) => {
              event?.preventDefault?.();
              if (!failed) { failed = true; reject(putReq.error); }
            };
            putReq.onsuccess = () => {
              pending -= 1;
              if (!failed && pending === 0) resolve({ key: cat.key, display: label, count: rows.length });
            };
          }
        };
      };
    }));
  }

  function getAllSkills() {
    return runRead(db, ['skills'], (tx) => idbRequest(tx.objectStore('skills').getAll()));
  }

  function getSkill(slug) {
    return runRead(db, ['skills'], (tx) => idbRequest(tx.objectStore('skills').get(slug)).then((row) => row || null));
  }

  function putSkill(skill) {
    const copy = copyRecord(skill);
    if (!copy.slug) return Promise.reject(new TypeError('skill.slug required'));
    return runWrite(db, ['skills'], (tx) => idbRequest(tx.objectStore('skills').put(copy)).then(() => copy));
  }

  function deleteSkill(slug) {
    return runWrite(db, ['skills'], (tx) => idbRequest(tx.objectStore('skills').delete(slug)).then(() => true));
  }

  function readBlobRecord(key) {
    return runRead(db, ['blobs'], (tx) => idbRequest(tx.objectStore('blobs').get(key)).then((row) => row || null));
  }

  function getBlob(key) {
    return readBlobRecord(key).then((rec) => rec?.blob || null);
  }

  function putBlob(key, blob) {
    if (key == null || key === '') return Promise.reject(new TypeError('blob key required'));
    if (!blob || typeof blob !== 'object') return Promise.reject(new TypeError('blob required'));
    const type = blob.type || 'application/octet-stream';
    const size = blob.size || 0;
    const createdAt = Date.now();
    return runWrite(db, ['blobs'], (tx) => new Promise((resolve, reject) => {
      const store = tx.objectStore('blobs');
      const getReq = store.get(key);
      getReq.onerror = rejectRequest(reject);
      getReq.onsuccess = () => {
        const prev = getReq.result;
        const rev = (Number(prev?.rev) || 0) + 1;
        const record = { key, blob, type, size, rev, createdAt };
        const putReq = store.put(record);
        putReq.onerror = rejectRequest(reject);
        putReq.onsuccess = () => resolve({ key, rev, size, type });
      };
    })).then((saved) => {
      dropUrl(key);
      return saved;
    });
  }

  function deleteBlob(key) {
    return runWrite(db, ['blobs'], (tx) => idbRequest(tx.objectStore('blobs').delete(key)).then(() => true)).then((ok) => {
      dropUrl(key);
      return ok;
    });
  }

  async function getBlobUrl(key) {
    const rec = await readBlobRecord(key);
    if (!rec?.blob) {
      dropUrl(key);
      return null;
    }
    const cached = urls.get(key);
    if (cached && cached.rev === rec.rev && cached.url) return cached.url;
    if (cached?.url) {
      try { urlApi.revokeObjectURL(cached.url); } catch { /* already revoked */ }
    }
    const url = urlApi.createObjectURL(rec.blob);
    urls.set(key, { rev: rec.rev, url });
    return url;
  }

  function getMeta(k, fallback = null) {
    return runRead(db, ['meta'], (tx) => idbRequest(tx.objectStore('meta').get(k)).then((row) => (row ? row.v : fallback)));
  }

  function setMeta(k, v) {
    return runWrite(db, ['meta'], (tx) => idbRequest(tx.objectStore('meta').put({ k, v })).then(() => v));
  }

  function counts() {
    return runRead(db, ['items', 'snips', 'skills'], (tx) => {
      const state = tx.objectStore('items').index('state');
      const requests = [
        state.count('saved'),
        state.count('queued'),
        state.count('discarded'),
        tx.objectStore('snips').count(),
        tx.objectStore('skills').count(),
      ];
      return Promise.all(requests.map(idbRequest)).then(([saved, queued, discarded, snips, skills]) => (
        { saved, queued, discarded, snips, skills }
      ));
    });
  }

  function close() {
    revokeAllBlobUrls();
    try { db.close(); } catch { /* already closed */ }
  }

  return {
    getAllItems,
    getItemsByState,
    getItem,
    getItemByUrlKey,
    putItem,
    addItem,
    updateItem,
    deleteItem,
    getAllSnips,
    getSnip,
    addSnip,
    updateSnip,
    deleteSnip,
    renameSnipCategory,
    getAllSkills,
    getSkill,
    putSkill,
    deleteSkill,
    getBlob,
    putBlob,
    deleteBlob,
    getBlobUrl,
    revokeBlobUrl,
    revokeAllBlobUrls,
    getMeta,
    setMeta,
    counts,
    close,
  };
}

export function openStore({ dbName = 'design-board-web-v1', indexedDBImpl = globalThis.indexedDB, urlApi = globalThis.URL } = {}) {
  if (!indexedDBImpl || typeof indexedDBImpl.open !== 'function') {
    return Promise.reject(new Error('IndexedDB is not available'));
  }
  return new Promise((resolve, reject) => {
    let req;
    try { req = indexedDBImpl.open(dbName, 1); }
    catch (err) { reject(mapQuota(err)); return; }
    req.onupgradeneeded = () => {
      try { upgrade(req.result); }
      catch (err) { reject(mapQuota(err)); }
    };
    req.onerror = () => reject(mapQuota(req.error));
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
    req.onsuccess = () => resolve(createApi(req.result, urlApi));
  });
}
