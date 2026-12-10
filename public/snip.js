// Snip mode: drag a box on a saved screenshot (or a Discover card), trim it,
// then save it into a named collection (Logos, Buttons, …).
import { downloadUrl, nobgFilename, makeNobg } from './nobg.js';

let api, esc, toast, S, $, openSite, refreshTabCounts, downloadSnip;
let active = false;
let categories = [];
let snipData = { groups: [], categories: [] };

export const isSnipping = () => active;

export async function loadSnips() {
  const r = await api('/snips');
  snipData = r; S.counts = r.counts || S.counts;
  renderSnips(); renderCountsSnips();
  categories = (r.categories || []).map(c => c.display);
}

function renderCountsSnips() {
  const n = $('#n-snips'); if (n) n.textContent = S.counts.snips ?? (snipData.snips || []).length ?? 0;
}

export function renderSnips() {
  const wrap = $('#snip-groups'); const empty = $('#snips-empty');
  if (!wrap) return;
  const groups = snipData.groups || [];
  empty.hidden = groups.length > 0;
  wrap.hidden = !groups.length;
  wrap.innerHTML = groups.map(g => `
    <section class="snip-cat" data-key="${esc(g.key)}">
      <header class="snip-cat-h">
        <h2>${esc(g.display)}</h2>
        <span class="muted">${g.snips.length}</span>
        <button class="ghost" data-rename="${esc(g.key)}" data-display="${esc(g.display)}">Rename</button>
      </header>
      <div class="snip-grid">${g.snips.map(snipCard).join('')}</div>
    </section>`).join('');
}

function shownSrc(s) {
  return (s.showNobg && s.nobg) ? s.nobg : s.image;
}

/** Cache-bust http(s) and relative URLs. Blob and data URLs must stay intact. */
export function bustUrl(src, stamp) {
  if (!src) return src || '';
  if (/^(blob:|data:)/i.test(src)) return src;
  if (stamp == null || stamp === '') return src;
  return src + '?t=' + stamp;
}

function bgToggleHtml(s, compact) {
  const rem = !!(s.showNobg && s.nobg);
  return `<div class="bg-toggle${compact ? ' compact' : ''}" data-snip="${s.id}">
    <span class="bg-toggle-label">Background</span>
    <div class="seg" role="group" aria-label="Background">
      <button type="button" class="seg-opt${rem ? '' : ' on'}" data-bg="original">Original</button>
      <button type="button" class="seg-opt${rem ? ' on' : ''}" data-bg="removed">Removed</button>
    </div>
  </div>`;
}
function snipCard(s) {
  const pal = (s.palette || []).slice(0, 5).map(p => `<i style="background:${esc(p.hex || p)}"></i>`).join('');
  const src = shownSrc(s);
  return `<article class="snip-card" data-id="${s.id}">
    <div class="snip-thumb"><img src="${esc(src)}" alt="" loading="lazy" draggable="false"></div>
    <div class="snip-meta">
      <span class="host">${esc(s.sourceHost || s.sourceTitle || '')}</span>
      ${pal ? `<div class="strip">${pal}</div>` : ''}
      ${bgToggleHtml(s, true)}
      <button type="button" class="btn snip-dl" data-act="dl">Download</button>
    </div>
  </article>`;
}

function openSnipDrawer(id) {
  const s = (snipData.snips || []).find(x => x.id === id); if (!s) return;
  const d = $('#drawer'); const cats = (snipData.categories || []).map(c => `<option value="${esc(c.display)}"></option>`).join('');
  d.innerHTML = `<button class="ghost icon dr-close" data-a="close" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    <div class="dr-shot snip-hero">${shownSrc(s) ? `<img src="${esc(shownSrc(s))}" alt="" draggable="false">` : ''}</div>
    <div class="dr-body">
      <h2>${esc(s.category)}</h2>
      <div class="dr-url">${esc(s.sourceTitle || s.sourceHost)}</div>
      ${s.sourceUrl ? `<p class="dr-desc"><a href="${esc(s.sourceUrl)}" data-a="src">${esc(s.sourceUrl)}</a></p>` : ''}
      ${s.svg ? `<p class="muted">Vector SVG saved with this snip.</p>` : ''}
      ${(s.palette || []).length ? `<div class="sec"><h4>Palette</h4><div class="swatches">${s.palette.map(p => `<button class="sw" data-hex="${esc(p.hex || p)}" title="Click to copy"><i style="background:${esc(p.hex || p)}"></i><span>${esc(p.hex || p)}</span></button>`).join('')}</div></div>` : ''}
      <div class="sec"><h4>Move to</h4><input class="tin" id="move-cat" list="cat-list" value="${esc(s.category)}" placeholder="Category"><datalist id="cat-list">${cats}</datalist></div>
      ${bgToggleHtml(s)}
      <div class="btnrow">
        <button class="btn solid" data-a="dl">Download</button>
        <button class="btn" data-a="src">Open source ↗</button>${s.svg ? `<button class="btn" data-a="svg">Open SVG</button>` : ''}<button class="btn danger" data-a="del">Delete</button>
      </div>
    </div>`;
  d.hidden = false; $('#scrim').hidden = false;
  S.drawerId = 'snip:' + id;
  d.onclick = async e => {
    const t = e.target.closest('[data-a],[data-hex],[data-bg]'); if (!t) return;
    if (t.dataset.a === 'close') closeSnipDrawer();
    else if (t.dataset.a === 'src' && s.sourceUrl) { e.preventDefault(); openSite(s.sourceUrl); }
    else if (t.dataset.a === 'svg' && s.svg) window.open(s.svg, '_blank', 'noopener');
    else if (t.dataset.a === 'dl') { e.preventDefault(); downloadShown(s); }
    else if (t.dataset.bg) { e.preventDefault(); setBackground(s, t.dataset.bg === 'removed'); }
    else if (t.dataset.a === 'del') {
      if (t.dataset.sure) { await api(`/snips/${id}`, 'DELETE'); closeSnipDrawer(); toast('Snip deleted'); await loadSnips(); }
      else { t.dataset.sure = 1; t.textContent = 'Really delete?'; setTimeout(() => { t.dataset.sure = ''; t.textContent = 'Delete'; }, 3000); }
    } else if (t.dataset.hex) navigator.clipboard.writeText(t.dataset.hex).then(() => toast(`Copied <code>${t.dataset.hex}</code>`, 1500));
  };
  $('#move-cat').onchange = $('#move-cat').onkeydown = async e => {
    if (e.type === 'keydown' && e.key !== 'Enter') return;
    const v = e.target.value.trim(); if (!v || v === s.category) return;
    await api(`/snips/${id}`, 'PATCH', { category: v }); toast(`Moved to ${esc(v)}`); closeSnipDrawer(); await loadSnips();
  };
}
function closeSnipDrawer() { S.drawerId = null; $('#drawer').hidden = true; $('#scrim').hidden = true; }

// ---------- start / overlay ----------
const HANDLE = ['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se'];

export function currentSource() {
  if (S.liveItem) return { url: S.liveItem.url, title: S.liveItem.title, host: S.liveItem.host, itemId: S.liveItem.id };
  const top = S.deck && S.deck[0];
  if (S.tab === 'discover' && top) return { url: top.url, title: top.title, host: top.host, itemId: top.id };
  return null;
}

export function startSnipForCurrent() {
  const live = $('#live-overlay');
  if (live && !live.hidden) {
    const body = $('#live-body');
    const img = $('#live-body img');
    if (!img || !img.naturalWidth) {
      toast('Screenshot isn’t loaded yet. Close this and try Re-capture in the details panel.');
      return;
    }
    return startSnip({ host: body, img, source: currentSource() });
  }
  if (S.tab === 'discover') {
    const host = $('#dbody');
    if (!host) { toast('Open a site in Discover first'); return; }
    const img = $('#deck .dcard.front .shotfull img');
    if (!img || !img.naturalWidth) { toast('This card has no screenshot yet'); return; }
    return startSnip({ host, img, source: currentSource() });
  }
  toast('Open Discover, or view a saved screenshot, then press S');
}

export function startSnip({ host, img, source }) {
  if (!host) return;
  if (active) { stopSnip(); return; }
  active = true;
  host.classList.add('snip-host');
  const layer = document.createElement('div');
  layer.id = 'snip-layer';
  layer.innerHTML = `
    <div class="snip-hint" id="snip-hint">Drag around what you want</div>
    <div class="snip-box" id="snip-box" hidden>
      <div class="snip-raw" id="snip-raw" hidden></div>
      ${HANDLE.map(h => `<i class="h h-${h}" data-h="${h}"></i>`).join('')}
    </div>
    <form class="snip-save" id="snip-save" hidden autocomplete="off">
      <label>Save as</label>
      <input id="snip-cat" type="text" maxlength="40" placeholder="logo, button, heading…" list="snip-cats" aria-label="Save as">
      <datalist id="snip-cats"></datalist>
      <button type="button" class="ghost" id="snip-raw-btn" hidden>Use my box</button>
      <button type="submit" class="snip-check" title="Save" aria-label="Save">
        <svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>
      </button>
    </form>`;
  host.append(layer);
  fillCats();
  const st = {
    host, img, source: source || currentSource() || { url: '', title: '', host: '' },
    dragging: false, resizing: null,
    origin: null, raw: null, snapped: null, using: 'snap',
    meta: null, startX: 0, startY: 0, box0: null,
  };
  layer._st = st;

  const toLocal = (e) => { const r = host.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  layer.addEventListener('pointerdown', ev => {
    if (ev.target.closest('.snip-save')) return;
    const h = ev.target.dataset.h;
    if (h && st.raw) { st.resizing = h; st.box0 = { ...currentBox(st) }; st.startX = ev.clientX; st.startY = ev.clientY; layer.setPointerCapture(ev.pointerId); ev.preventDefault(); return; }
    if (ev.target.closest('#snip-box') && st.raw && !ev.target.dataset.h) {
      st.resizing = 'move'; st.box0 = { ...currentBox(st) }; st.startX = ev.clientX; st.startY = ev.clientY; layer.setPointerCapture(ev.pointerId); ev.preventDefault(); return;
    }
    const p = toLocal(ev);
    st.dragging = true; st.origin = p; st.raw = { x: p.x, y: p.y, w: 0, h: 0 }; st.snapped = null; st.using = 'raw'; st.meta = null;
    $('#snip-save').hidden = true; $('#snip-raw-btn').hidden = true;
    paint(st); layer.setPointerCapture(ev.pointerId); ev.preventDefault();
  });
  layer.addEventListener('pointermove', ev => {
    if (st.dragging && st.origin) {
      const p = toLocal(ev);
      st.raw = norm(st.origin.x, st.origin.y, p.x, p.y);
      paint(st);
    } else if (st.resizing && st.box0) {
      const dx = ev.clientX - st.startX, dy = ev.clientY - st.startY;
      let b = { ...st.box0 };
      const r = st.resizing;
      if (r === 'move') { b.x += dx; b.y += dy; }
      else {
        if (r.includes('w')) { b.x += dx; b.w -= dx; } if (r.includes('e')) b.w += dx;
        if (r.includes('n')) { b.y += dy; b.h -= dy; } if (r.includes('s')) b.h += dy;
      }
      if (b.w < 0) { b.x += b.w; b.w = -b.w; } if (b.h < 0) { b.y += b.h; b.h = -b.h; }
      st.snapped = { ...clamp(b, host) }; st.using = 'snap'; st.raw = st.raw || st.snapped;
      paint(st);
    }
  });
  const endPointer = async () => {
    if (st.dragging) {
      st.dragging = false;
      const b = st.raw; if (!b || b.w < 8 || b.h < 8) { hideBox(); $('#snip-hint').textContent = 'Drag around what you want'; return; }
      await maybeSnap(st);
    }
    st.resizing = null;
  };
  layer.addEventListener('pointerup', endPointer);
  layer.addEventListener('pointercancel', endPointer);

  $('#snip-raw-btn').onclick = ev => { ev.preventDefault(); st.using = st.using === 'raw' ? 'snap' : 'raw'; $('#snip-raw-btn').textContent = st.using === 'raw' ? 'Use snapped box' : 'Use my box'; paint(st); $('#snip-cat').focus(); };
  $('#snip-save').onsubmit = ev => { ev.preventDefault(); confirmSave(st); };
  $('#snip-cat').addEventListener('keydown', ev => ev.stopPropagation());

  $('#snip-hint').textContent = 'Drag around what you want · Esc to cancel';
  document.body.classList.add('snipping');
}

function fillCats() {
  const dl = $('#snip-cats'); if (!dl) return;
  const known = ['Logos', 'Buttons', 'Icons', 'Headings', 'Fonts', 'Colours', ...categories];
  dl.innerHTML = [...new Set(known)].map(c => `<option value="${esc(c)}"></option>`).join('');
}

function norm(x1, y1, x2, y2) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}
function clamp(b, host) {
  const w = host.clientWidth, h = host.clientHeight;
  let { x, y, w: bw, h: bh } = b;
  if (x < 0) { bw += x; x = 0; } if (y < 0) { bh += y; y = 0; }
  if (x + bw > w) bw = w - x; if (y + bh > h) bh = h - y;
  return { x: Math.round(x), y: Math.round(y), w: Math.max(1, Math.round(bw)), h: Math.max(1, Math.round(bh)) };
}
function currentBox(st) { return st.using === 'snap' && st.snapped ? st.snapped : st.raw; }

function paint(st) {
  const box = $('#snip-box'), rawEl = $('#snip-raw'), hint = $('#snip-hint');
  const b = currentBox(st); if (!b || b.w < 1) { box.hidden = true; return; }
  box.hidden = false;
  box.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
  if (st.snapped && st.raw && st.using === 'snap') {
    rawEl.hidden = false;
    rawEl.style.cssText = `left:${st.raw.x - b.x}px;top:${st.raw.y - b.y}px;width:${st.raw.w}px;height:${st.raw.h}px`;
  } else rawEl.hidden = true;
  if (st.snapped && !st.dragging) hint.textContent = st.using === 'snap' ? 'Snapped to the element · Enter to save, drag edges to nudge' : 'Using your box · Enter to save';
  else if (st.dragging) hint.textContent = `${Math.round(b.w)} × ${Math.round(b.h)}`;
}

function hideBox() { const b = $('#snip-box'); if (b) b.hidden = true; }

async function maybeSnap(st) {
  st.snapped = null; st.using = 'raw'; st.meta = null;
  const rawBtn = $('#snip-raw-btn');
  if (rawBtn) rawBtn.hidden = true;
  const hint = $('#snip-hint');
  if (hint) hint.textContent = 'Enter to save, or drag edges to adjust';
  paint(st);
  showSave(st);
}

function showSave(st) {
  const form = $('#snip-save'); form.hidden = false;
  positionSave(st);
  const input = $('#snip-cat'); input.value = input.value || ''; input.focus(); input.select();
}

function positionSave(st) {
  const form = $('#snip-save'); const b = currentBox(st); if (!b) return;
  const hw = st.host.clientWidth, hh = st.host.clientHeight;
  const fw = 320, fh = 56;
  let left = b.x, top = b.y + b.h + 10;
  if (top + fh > hh - 8) top = b.y - fh - 10;
  if (top < 8) top = Math.min(hh - fh - 8, Math.max(8, b.y + 8));
  if (left + fw > hw - 8) left = Math.max(8, hw - fw - 8);
  if (left < 8) left = 8;
  form.style.left = left + 'px'; form.style.top = top + 'px';
}

async function confirmSave(st) {
  const name = $('#snip-cat').value.trim();
  if (!name) { $('#snip-cat').focus(); toast('Type what it is — for example logo'); return; }
  const form = $('#snip-save'); const btn = form.querySelector('.snip-check'); btn.disabled = true;
  try {
    const shot = await captureRegion(st);
    if (!shot) { toast('Couldn’t capture that area' + (confirmSave.lastError ? ' — ' + confirmSave.lastError : '')); btn.disabled = false; return; }
    const palette = shot.palette && shot.palette.length ? shot.palette : (st.meta && st.meta.colors) || [];
    const r = await api('/snips', 'POST', {
      category: name, image: shot.dataUrl, svg: (st.meta && st.meta.svg) || '',
      palette, sourceUrl: st.source.url, sourceTitle: st.source.title, sourceHost: st.source.host, itemId: st.source.itemId || null,
    });
    S.counts = r.counts || S.counts;
    renderCountsSnips(); if (typeof refreshTabCounts === 'function') refreshTabCounts();
    if (S.tab === 'snips') loadSnips();
    showPostSave(r.snip);
  } catch (e) { toast('Couldn’t save: ' + esc(e.message)); btn.disabled = false; }
}

export function stopSnip() {
  active = false;
  document.body.classList.remove('snipping');
  const layer = $('#snip-layer');
  if (layer && layer._st && layer._st.host) layer._st.host.classList.remove('snip-host');
  if (layer) layer.remove();
}

export function nudgeSnip(dx, dy, grow) {
  const layer = $('#snip-layer'); if (!layer || !layer._st) return;
  const st = layer._st; const b = { ...currentBox(st) };
  if (grow) { b.w += dx; b.h += dy; } else { b.x += dx; b.y += dy; }
  st.snapped = clamp(b, st.host); st.using = 'snap';
  paint(st); positionSave(st);
}

// ---------- capture ----------
function waitFrame() { return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); }

function paletteFromCanvas(c) {
  const w = 80, h = Math.max(1, Math.round(80 * c.height / Math.max(c.width, 1)));
  const t = document.createElement('canvas'); t.width = w; t.height = h;
  const x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(c, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data;
  const bins = new Map();
  for (let i = 0; i < w * h; i++) {
    const a = d[i * 4 + 3]; if (a < 30) continue;
    const r = d[i * 4] >> 4, g = d[i * 4 + 1] >> 4, b = d[i * 4 + 2] >> 4;
    const k = (r << 8) | (g << 4) | b; const e = bins.get(k) || [0, 0, r * 17, g * 17, b * 17]; e[0]++; e[1] += a; bins.set(k, e);
  }
  const cols = [...bins.values()].sort((a, b) => b[0] - a[0]).slice(0, 8)
    .map(([n, , r, g, b]) => ({ hex: '#' + [r, g, b].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join(''), n }));
  return cols.slice(0, 5);
}

function trimCanvas(c) {
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const { width: W, height: H } = c; const d = ctx.getImageData(0, 0, W, H).data;
  const corner = (i) => [d[i], d[i + 1], d[i + 2], d[i + 3]];
  const samples = [0, (W - 1) * 4, (H - 1) * W * 4, ((H * W) - 1) * 4].map(corner);
  const bg = samples.sort((a, b) => a[3] - b[3])[0];
  const empty = (i) => {
    const a = d[i + 3], r = d[i], g = d[i + 1], b = d[i + 2];
    if (a < 16) return true;
    if (bg[3] > 16 && Math.abs(r - bg[0]) < 14 && Math.abs(g - bg[1]) < 14 && Math.abs(b - bg[2]) < 14) return true;
    return false;
  };
  let minX = W, minY = H, maxX = 0, maxY = 0, found = false;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!empty((y * W + x) * 4)) { found = true; if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y; }
  }
  if (!found) return c;
  const pad = Math.round(Math.min(24, Math.max(6, Math.max(maxX - minX + 1, maxY - minY + 1) * 0.08)));
  let x = Math.max(0, minX - pad), y = Math.max(0, minY - pad);
  let w = Math.min(W - x, maxX - minX + 1 + pad * 2), h = Math.min(H - y, maxY - minY + 1 + pad * 2);
  const ar = w / h;
  if (ar > 0.8 && ar < 1.25) {
    const side = Math.min(Math.max(w, h), Math.min(W, H));
    x = Math.max(0, Math.min(W - side, Math.round(x - (side - w) / 2)));
    y = Math.max(0, Math.min(H - side, Math.round(y - (side - h) / 2)));
    w = h = Math.min(side, W - x, H - y);
  }
  if (w >= W - 2 && h >= H - 2) return c;
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  out.getContext('2d').drawImage(c, x, y, w, h, 0, 0, w, h);
  return out;
}

async function captureRegion(st) {
  const box = currentBox(st); if (!box) return null;
  const errors = [];
  const layer = $('#snip-layer');
  if (layer) layer.style.visibility = 'hidden';
  await waitFrame();
  let canvas = null;

  if (st.img && st.img.naturalWidth) {
    try {
      const ir = st.img.getBoundingClientRect();
      const hr = st.host.getBoundingClientRect();
      const scaleX = st.img.naturalWidth / ir.width;
      const scaleY = st.img.naturalHeight / ir.height;
      const sx = (hr.left + box.x - ir.left) * scaleX;
      const sy = (hr.top + box.y - ir.top) * scaleY;
      const sw = box.w * scaleX, sh = box.h * scaleY;
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(sw));
      canvas.height = Math.max(1, Math.round(sh));
      canvas.getContext('2d').drawImage(st.img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    } catch (e) { errors.push(e.message || String(e)); canvas = null; }
  } else {
    errors.push('screenshot not loaded');
  }

  if (layer) layer.style.visibility = '';
  if (!canvas) { confirmSave.lastError = errors.filter(Boolean).join('; ').slice(0, 160); return null; }

  canvas = trimCanvas(canvas);
  const palette = paletteFromCanvas(canvas);
  confirmSave.lastError = '';
  return { dataUrl: canvas.toDataURL('image/png'), palette, didTrim: true };
}

// ---------- screenshot overlay for a saved site ----------
export function openShotOverlay(item) {
  S.liveItem = item;
  const el = $('#live-overlay');
  const title = $('#live-title');
  if (title) title.innerHTML = `<b>${esc(item.title || item.host || '')}</b><span>${esc(item.host || '')}</span>`;
  const body = $('#live-body');
  if (body) {
    body.innerHTML = item && item.shot
      ? `<div class="shotfull"><img class="shot-overlay-img" src="${esc(item.shot)}" alt="" crossorigin="anonymous" draggable="false"></div>`
      : `<p class="muted">Screenshot not captured yet — close this and try Re-capture in the details panel.</p>`;
  }
  if (el) el.hidden = false;
}

export function closeShotOverlay() {
  stopSnip();
  const el = $('#live-overlay'); if (el) el.hidden = true;
  const body = $('#live-body'); if (body) body.innerHTML = '';
  S.liveItem = null;
}

// ---------- wire into the page ----------

function downloadShown(s) {
  const removed = !!(s.showNobg && s.nobg);
  const kind = removed ? 'nobg' : 'original';
  if (typeof downloadSnip === 'function') {
    downloadSnip(s, kind);
    return;
  }
  downloadUrl(shownSrc(s), nobgFilename(s, kind));
}
function paintBgToggle(root, s, busy) {
  if (!root) return;
  root.classList.toggle('busy', !!busy);
  const label = root.querySelector('.bg-toggle-label');
  if (label && !busy) label.textContent = 'Background';
  const rem = !!(s.showNobg && s.nobg);
  for (const b of root.querySelectorAll('[data-bg]')) {
    b.classList.toggle('on', b.dataset.bg === (rem ? 'removed' : 'original'));
    b.disabled = !!busy;
  }
}
function syncSnipPreview(s) {
  const src = shownSrc(s);
  const stamp = s.nobg ? (s._nobgAt || s.createdAt || '') : '';
  const bust = src ? bustUrl(src, stamp) : '';
  document.querySelectorAll(`.snip-card[data-id="${s.id}"] img`).forEach(img => { if (bust) img.src = bust; });
  const hero = document.querySelector('#drawer .snip-hero img, .snip-hero img');
  if (hero && String(S.drawerId || '') === 'snip:' + s.id && bust) hero.src = bust;
  const post = document.querySelector('#snip-save.post-save .post-preview img');
  if (post && bust) post.src = bust;
  document.querySelectorAll(`.bg-toggle[data-snip="${s.id}"]`).forEach(el => paintBgToggle(el, s, false));
}
function notePhotoProgress(toggles, key, current, total, told) {
  const name = typeof key === 'string' ? key : '';
  const downloading = /fetch|download|onnx|wasm|model/i.test(name);
  const pct = Number(total) > 0 ? ` ${Math.min(100, Math.round((Number(current) / Number(total)) * 100))}%` : '';
  const text = downloading ? `Downloading photo model${pct}` : 'Removing background';
  for (const el of toggles) {
    const label = el.querySelector('.bg-toggle-label');
    if (label) label.textContent = text;
  }
  if (downloading && !told.done) {
    told.done = true;
    toast('Downloading the photo model…');
  }
}
async function setBackground(s, wantRemoved) {
  const toggles = [...document.querySelectorAll(`.bg-toggle[data-snip="${s.id}"]`)];
  if (!wantRemoved) {
    if (s.showNobg) {
      const saved = await api(`/snips/${s.id}`, 'PATCH', { showNobg: false });
      Object.assign(s, saved.snip || { ...s, showNobg: false });
    } else s.showNobg = false;
    const live = (snipData.snips || []).find(x => x.id === s.id); if (live) Object.assign(live, s);
    syncSnipPreview(s);
    return s;
  }
  try {
    toggles.forEach(el => paintBgToggle(el, s, true));
    if (!s.nobg) {
      const told = { done: false };
      const r = await makeNobg(s, {
        kind: 'auto',
        api,
        onProgress: (key, current, total) => notePhotoProgress(toggles, key, current, total, told),
      });
      if (r.method === 'flat-fallback') {
        toast(`Photo model unavailable (${esc(r.fallbackReason || 'error')}). Flat background removal was used instead.`);
      }
      let snip = r.snip;
      if (!snip || !snip.nobg) {
        const saved = await api(`/snips/${s.id}/nobg`, 'POST', { image: r.dataUrl, method: r.method });
        if (saved.error) throw new Error(saved.error);
        snip = saved.snip;
      }
      Object.assign(s, snip);
      s._nobgAt = Date.now();
    }
    if (!s.showNobg) {
      const saved = await api(`/snips/${s.id}`, 'PATCH', { showNobg: true });
      Object.assign(s, saved.snip || { ...s, showNobg: true });
    } else s.showNobg = true;
    const live = (snipData.snips || []).find(x => x.id === s.id); if (live) Object.assign(live, s);
    syncSnipPreview(s);
    return s;
  } catch (e) {
    s.showNobg = false;
    toggles.forEach(el => paintBgToggle(el, s, false));
    toast('Couldn’t remove the background: ' + esc(e.message || e));
    throw e;
  }
}
function showPostSave(snip) {
  const form = $('#snip-save'); if (!form) { toast(`Saved to <b>${esc(snip.category)}</b>`); stopSnip(); return; }
  snip.showNobg = false;
  form.classList.add('post-save');
  form.innerHTML = `<div class="post-preview"><img src="${esc(shownSrc(snip))}" alt="" draggable="false"></div>
    <div class="post-copy"><b>Saved to ${esc(snip.category)}</b>
      <span class="muted">Toggle the background if you want, then download — or just keep it.</span></div>
    ${bgToggleHtml(snip)}
    <button type="button" class="btn solid" id="post-dl">Download</button>
    <button type="button" class="ghost" id="post-done">Done</button>`;
  form.hidden = false;
  form.querySelectorAll('[data-bg]').forEach(btn => {
    btn.onclick = ev => { ev.preventDefault(); setBackground(snip, btn.dataset.bg === 'removed'); };
  });
  $('#post-dl').onclick = ev => { ev.preventDefault(); downloadShown(snip); };
  $('#post-done').onclick = ev => { ev.preventDefault(); stopSnip(); };
}

export function initSnip(deps) {
  ({ api, esc, toast, S, $, openSite, refreshTabCounts, downloadSnip } = deps);
  $('#snip-groups')?.addEventListener('click', e => {
    const ren = e.target.closest('[data-rename]');
    if (ren) {
      const next = prompt('Rename this collection', ren.dataset.display);
      if (next && next.trim()) api('/snips/rename-category', 'POST', { fromKey: ren.dataset.rename, display: next.trim() }).then(() => loadSnips());
      return;
    }
    const bgBtn = e.target.closest('[data-bg]');
    const act = e.target.closest('[data-act]');
    const card = e.target.closest('.snip-card');
    if (bgBtn && card) {
      e.preventDefault(); e.stopPropagation();
      const sn = (snipData.snips || []).find(x => x.id === +card.dataset.id);
      if (sn) setBackground(sn, bgBtn.dataset.bg === 'removed');
      return;
    }
    if (act && card) {
      e.preventDefault(); e.stopPropagation();
      const sn = (snipData.snips || []).find(x => x.id === +card.dataset.id);
      if (!sn) return;
      if (act.dataset.act === 'dl') downloadShown(sn);
      return;
    }
    if (card) openSnipDrawer(+card.dataset.id);
  });
  $('#btn-live-close')?.addEventListener('click', closeShotOverlay);
  $('#btn-live-open')?.addEventListener('click', () => { if (S.liveItem) openSite(S.liveItem.url); });
  $('#btn-live-snip')?.addEventListener('click', () => startSnipForCurrent());
  document.addEventListener('click', e => {
    if (e.target.closest('#dc-snip')) { e.preventDefault(); e.stopPropagation(); startSnipForCurrent(); }
  });
}

export function handleSnipKey(e) {
  const typing = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
  if (active) {
    if (e.key === 'Escape') { e.preventDefault(); stopSnip(); return true; }
    if (e.key === 'Enter' && !typing) { e.preventDefault(); const st = $('#snip-layer')?._st; if (st && currentBox(st)) confirmSave(st); return true; }
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) && !typing) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      nudgeSnip(dx, dy, e.altKey); return true;
    }
    return ['s', 'S'].includes(e.key) ? (e.preventDefault(), stopSnip(), true) : true;
  }
  if (typing) return false;
  if ((e.key === 's' || e.key === 'S') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const live = $('#live-overlay');
    if (S.tab === 'discover' || (S.liveItem && live && !live.hidden)) { e.preventDefault(); startSnipForCurrent(); return true; }
  }
  const live = $('#live-overlay');
  if (e.key === 'Escape' && S.liveItem && live && !live.hidden) { e.preventDefault(); closeShotOverlay(); return true; }
  if (e.key === 'Escape' && String(S.drawerId || '').startsWith('snip:')) { closeSnipDrawer(); return true; }
  return false;
}
