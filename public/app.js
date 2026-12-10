import { openStore } from './store.js';
import { createClientApi } from './client-api.js';
import { initSnip, loadSnips, startSnipForCurrent, handleSnipKey, isSnipping, openShotOverlay, closeShotOverlay, stopSnip } from './snip.js';
import { initSkills } from './skills.js';
import { initTips } from './tips.js';

const $ = (s, r = document) => r.querySelector(s);
function overlayOpen() {
  const open = (sel) => { const el = $(sel); return !!el && !el.hidden; };
  return open('#drawer') || open('#skills-drawer') || open('#skill-modal') || open('#live-overlay') || isSnipping();
}
const tips = initTips({ isObscured: overlayOpen });
{
  const hideTips = () => { if (overlayOpen()) tips.hide(); };
  const tipWatch = new MutationObserver(hideTips);
  for (const id of ['drawer', 'skills-drawer', 'skill-modal', 'live-overlay']) {
    const node = document.getElementById(id);
    if (node) tipWatch.observe(node, { attributes: true, attributeFilter: ['hidden'] });
  }
  tipWatch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let api = async () => { throw new Error('Board storage is unavailable'); };
let downloadSnip = async () => {};
let downloadSkillZip = async () => {};
let geminiKeyStore = { get() { return ''; }, set() {}, clear() {}, isPersisted() { return false; } };
const SUN = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const MOON = '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/></svg>';
const STAR = '<svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>';
const FAMCOL = { red: '#e5484d', orange: '#f76b15', yellow: '#f5c000', green: '#30a46c', teal: '#12a594', blue: '#3b82f6', purple: '#8e4ec6', pink: '#e93d82', neutral: '#9a978c' };

const S = { tab: 'saved', items: [], counts: {}, filter: 'all', fam: null, tag: null, search: '', drawerId: null, deck: [], history: [], busy: false, mode: 'shot' };
S.mode = 'shot';

let skills = {
  isSkillsDrawerOpen: () => false,
  closeSkillsDrawer() {},
  syncItems() {},
  isSelected: () => false,
  toggleSelect() {},
  isSelecting: () => false,
  isModalOpen: () => false,
  closeModal() {},
  exitSelectMode() {},
  enterSelectMode() {},
  openSkillsDrawer() {},
  checkActiveJob: async () => null,
};

// ---------- theme ----------
function applyThemeIcon() { const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme:dark)').matches; $('#btn-theme').innerHTML = dark ? SUN : MOON; }
$('#btn-theme').onclick = () => { const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme:dark)').matches; const t = dark ? 'light' : 'dark'; document.documentElement.dataset.theme = t; try { localStorage.setItem('db-theme', t); } catch {} applyThemeIcon(); };
applyThemeIcon();
$('#btn-tips').onclick = () => {
  if (tips.isVisible() && tips.getCurrentTab() === S.tab) tips.hide();
  else tips.showForTab(S.tab, { force: true });
};

// ---------- toasts ----------
function toast(html, ms = 3600, action) {
  const el = document.createElement('div'); el.className = 'toast'; el.innerHTML = `<span>${html}</span>`;
  if (action) { const b = document.createElement('button'); b.textContent = action.label; b.onclick = () => { action.fn(); el.remove(); }; el.append(b); }
  $('#toasts').append(el); setTimeout(() => el.remove(), ms);
}

// ---------- tabs ----------
function setTab(t) {
  if (isSnipping()) stopSnip();
  if (t !== 'saved') closeShotOverlay();
  if (skills.isSkillsDrawerOpen()) skills.closeSkillsDrawer();
  S.tab = t; document.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  $('#view-saved').hidden = t !== 'saved'; $('#view-discover').hidden = t !== 'discover';
  const vs = $('#view-snips'); if (vs) vs.hidden = t !== 'snips';
  if (t === 'discover') loadDeck();
  else if (t === 'snips') loadSnips();
  else loadItems();
  try { location.hash = t; } catch {}
  requestAnimationFrame(() => tips.showForTab(t));
}
document.querySelectorAll('.tab').forEach(b => b.onclick = () => setTab(b.dataset.tab));

// ---------- saved board ----------
async function loadItems() {
  const r = await api('/items'); S.items = r.items; S.counts = r.counts; skills.syncItems(S.items); renderBoard(); renderCounts(); schedulePoll();
}
function renderCounts() { $('#n-saved').textContent = S.counts.saved ?? S.items.length; $('#n-queue').textContent = S.counts.queued ?? 0; const n = $('#n-snips'); if (n) n.textContent = S.counts.snips ?? 0; }
let pollT;
function schedulePoll() {
  clearTimeout(pollT);
  const working = S.items.some(i => i.enrich === 'pending' || i.enrich === 'running') || (S.counts.finder && S.counts.finder.running) || S.counts.working;
  if (working && !document.hidden) pollT = setTimeout(() => S.tab === 'saved' ? loadItems() : refreshCounts(), 1600);
}
async function refreshCounts() { try { S.counts = await api('/status'); renderCounts(); schedulePoll(); } catch {} }

function matches(i) {
  if (S.filter === 'fav' && !i.favourite) return false;
  if ((S.filter === 'light' || S.filter === 'dark') && i.theme !== S.filter) return false;
  if (S.fam && !i.families.includes(S.fam)) return false;
  if (S.tag && !i.tags.includes(S.tag)) return false;
  if (S.search) { const hay = [i.title, i.host, i.url, i.description, i.note, i.tags.join(' '), i.fonts.map(f => f.family).join(' ')].join(' ').toLowerCase(); if (!S.search.toLowerCase().split(/\s+/).every(w => hay.includes(w))) return false; }
  return true;
}
function starButtonHTML(favourite) {
  return favourite
    ? `<button type="button" class="pill star" data-act="unstar" title="Remove from favourites">${STAR}Favourite</button>`
    : `<button type="button" class="pill star-off" data-act="star" title="Add to favourites">${STAR}</button>`;
}
function cardHTML(i) {
  const working = i.enrich === 'pending' || i.enrich === 'running';
  const pal = i.palette.length ? `<div class="strip">${i.palette.map(p => `<i style="background:${p.hex};flex:${Math.max(p.share, .06)}"></i>`).join('')}</div>` : '';
  const shot = i.shot ? `<img src="${esc(i.shot)}" alt="" loading="lazy" draggable="false">` : `<div class="ph ${working ? 'shimmer' : ''}">${working ? '' : esc(i.host)}</div>`;
  const fav = i.favicon ? `<img src="${esc(i.favicon)}" alt="" draggable="false">` : esc((i.host || '?')[0].toUpperCase());
  const picked = skills.isSelected(i.id);
  return `<article class="card${picked ? ' selected' : ''}" data-id="${i.id}">
    <div class="shot" data-act="visit">${shot}
      <button type="button" class="card-check" data-act="select" aria-pressed="${picked ? 'true' : 'false'}" title="Select for skill"><svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></button>
      <div class="badge">${starButtonHTML(i.favourite)}${i.theme ? `<span class="pill">${i.theme}</span>` : ''}</div>
      <div class="hover-actions"><button class="mini" data-act="visit">Open ↗</button><button class="mini" data-act="details">Details</button></div>
    </div>
    <div class="meta" data-act="details">
      <div class="row1"><span class="fav">${fav}</span><span class="title">${esc(i.title)}</span></div>
      <div class="host">${esc(i.host)}</div>${pal}
      ${i.tags.length ? `<div class="tags">${i.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
      ${i.note ? `<p class="note">${esc(i.note)}</p>` : ''}
      ${working ? `<div class="status"><span class="spin"></span>Grabbing screenshot, colours & fonts…</div>` : (i.enrich === 'partial' || i.enrich === 'failed') ? `<div class="status" title="${esc(i.error)}">⚠ ${i.enrich === 'failed' ? 'Couldn’t read this site' : 'Partly captured'}</div>` : ''}
    </div></article>`;
}
let lastGridSig = '';
function gridSig(has, list) {
  return JSON.stringify([has ? 1 : 0, list.map(i => [i.id, i.enrich, i.shot, i.favicon, i.title, i.host, i.favourite, i.theme, i.note, i.tags.join(','), i.palette.length, i.error])]);
}
function syncCardSelection() {
  for (const card of document.querySelectorAll('#grid .card')) {
    const picked = skills.isSelected(+card.dataset.id);
    card.classList.toggle('selected', picked);
    const chk = card.querySelector('.card-check');
    if (chk) chk.setAttribute('aria-pressed', picked ? 'true' : 'false');
  }
}
function renderBoard() {
  const has = S.items.length > 0;
  const filters = $('#filters');
  const filtersWereHidden = filters.hidden;
  filters.hidden = !has; $('#empty').hidden = has;
  const fams = {}; S.items.forEach(i => i.families.forEach(f => { if (f !== 'neutral') fams[f] = (fams[f] || 0) + 1; }));
  $('#dots').innerHTML = Object.keys(FAMCOL).filter(f => fams[f]).map(f => `<button class="dot ${S.fam === f ? 'on' : ''}" data-fam="${f}" title="${f} (${fams[f]})" style="background:${FAMCOL[f]}"></button>`).join('');
  const tags = {}; S.items.forEach(i => i.tags.forEach(t => tags[t] = (tags[t] || 0) + 1));
  $('#tagrow').innerHTML = Object.entries(tags).sort((a, b) => b[1] - a[1]).map(([t, n]) => `<button class="chip ${S.tag === t ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)} · ${n}</button>`).join('');
  const list = S.items.filter(matches);
  const nextSig = gridSig(has, list);
  const grid = $('#grid');
  if (nextSig === lastGridSig && grid.childElementCount) syncCardSelection();
  else {
    grid.innerHTML = list.map(cardHTML).join('') || (has ? `<p class="muted">Nothing matches those filters.</p>` : '');
    lastGridSig = nextSig;
  }
  if (S.drawerId) { const it = S.items.find(i => i.id === S.drawerId); if (it && ($('#drawer').dataset.sig !== sig(it))) openDrawer(it.id, true); }
  if (filters.hidden !== filtersWereHidden) tips.reposition();
}
const sig = i => [i.enrich, i.shot, i.palette.length, i.favourite].join('|');
$('#grid').addEventListener('click', e => {
  const card = e.target.closest('.card'); if (!card) return;
  const id = +card.dataset.id; const it = S.items.find(i => i.id === id); if (!it) return;
  const a = e.target.closest('[data-act]'); const act = a ? a.dataset.act : '';
  if (act === 'select') { e.stopPropagation(); skills.toggleSelect(id); return; }
  if (act === 'star' || act === 'unstar') {
    e.stopPropagation();
    const prev = it.favourite;
    it.favourite = act === 'star';
    const has = S.items.length > 0;
    const list = S.items.filter(matches);
    if (list.some(i => i.id === id) && card.isConnected) {
      const btn = card.querySelector('[data-act="star"],[data-act="unstar"]');
      if (btn) btn.outerHTML = starButtonHTML(it.favourite);
      lastGridSig = gridSig(has, list);
      syncCardSelection();
    } else renderBoard();
    api(`/items/${id}`, 'PATCH', { favourite: it.favourite }).then(loadItems).catch(() => { it.favourite = prev; renderBoard(); });
    return;
  }
  if (skills.isSelecting()) { e.stopPropagation(); skills.toggleSelect(id); return; }
  if (!a) return;
  e.stopPropagation();
  if (act === 'visit') openSite(it.url);
  else if (act === 'details') openDrawer(id);
});
$('#search').oninput = e => { S.search = e.target.value.trim(); renderBoard(); };
$('#seg').onclick = e => { const b = e.target.closest('button'); if (!b) return; S.filter = b.dataset.f; document.querySelectorAll('#seg button').forEach(x => x.classList.toggle('on', x === b)); renderBoard(); };
$('#dots').onclick = e => { const b = e.target.closest('.dot'); if (!b) return; S.fam = S.fam === b.dataset.fam ? null : b.dataset.fam; renderBoard(); };
$('#tagrow').onclick = e => { const b = e.target.closest('.chip'); if (!b) return; S.tag = S.tag === b.dataset.tag ? null : b.dataset.tag; renderBoard(); };
function openSite(url) { window.open(url, '_blank', 'noopener,noreferrer'); }

// ---------- adding links ----------
function extractUrls(text) {
  const out = []; for (const line of String(text).split(/[\r\n\s,]+/)) { const t = line.trim(); if (!t) continue; if (/^https?:\/\//i.test(t) || /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t)) out.push(t); }
  return [...new Set(out)];
}
function isSelfApiOrOriginUrl(raw, origin = window.location.origin) {
  try {
    const base = origin || '';
    if (!base) return false;
    const originUrl = new URL(base);
    const trimmed = String(raw).trim();
    if (!trimmed) return false;
    let parsed;
    if (trimmed.startsWith('/')) parsed = new URL(trimmed, originUrl);
    else if (/^https?:\/\//i.test(trimmed)) parsed = new URL(trimmed);
    else parsed = new URL('https://' + trimmed);
    return parsed.host.toLowerCase() === originUrl.host.toLowerCase();
  } catch {
    return false;
  }
}
async function addLinks(urls) {
  if (!urls.length) { toast('That doesn’t look like a link'); return; }
  try {
    const r = await api('/add', 'POST', { urls }); S.counts = r.counts;
    const added = r.results.filter(x => x.added || x.revived), dup = r.results.filter(x => x.duplicate), bad = r.results.filter(x => x.error);
    if (added.length) toast(added.length === 1 ? `Saved <b>${esc(added[0].item.host)}</b> — capturing in the background` : `Saved ${added.length} links`);
    if (dup.length && !added.length) toast(`Already on your board — <b>${esc(dup[0].item.host)}</b>`);
    if (bad.length && !added.length && !dup.length) toast('That doesn’t look like a valid link');
    await loadItems();
    const focus = (added[0] || dup[0]); if (focus) { const el = $(`.card[data-id="${focus.item.id}"]`); if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); if (dup.length && !added.length) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1800); } } }
  } catch (e) { toast('Couldn’t save: ' + esc(e.message)); }
}
$('#paste-form').onsubmit = e => { e.preventDefault(); const v = $('#paste').value; $('#paste').value = ''; addLinks(extractUrls(v)); };
$('#paste').addEventListener('paste', e => { const t = e.clipboardData.getData('text'); const urls = extractUrls(t); if (urls.length) { e.preventDefault(); $('#paste').value = ''; if (S.tab !== 'saved') setTab('saved'); addLinks(urls); } });
document.addEventListener('paste', e => {
  const tg = e.target; if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA')) return;
  const urls = extractUrls(e.clipboardData.getData('text')); if (!urls.length) return; e.preventDefault();
  addLinks(urls);
});
let internalDrag = false;
document.addEventListener('dragstart', () => { internalDrag = true; }, true);
// A cancelled dragstart never reaches dragend. Clear it after this turn so a later
// external drop still saves, while a drop in the same turn still sees the flag.
document.addEventListener('dragstart', e => { queueMicrotask(() => { if (e.defaultPrevented) internalDrag = false; }); });
document.addEventListener('dragend', () => { internalDrag = false; });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  if (internalDrag) { internalDrag = false; return; }
  const t = (e.dataTransfer && (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text'))) || '';
  const u = extractUrls(t).filter(raw => !isSelfApiOrOriginUrl(raw));
  if (u.length) addLinks(u);
});

// ---------- drawer ----------
function closeDrawer() {
  S.drawerId = null; $('#drawer').hidden = true;
  if (!skills.isSkillsDrawerOpen()) $('#scrim').hidden = true;
}
$('#scrim').onclick = () => { if (skills.isSkillsDrawerOpen()) return; closeDrawer(); };
function openDrawer(id, keepScroll) {
  const i = S.items.find(x => x.id === id); if (!i) return; const prev = keepScroll ? $('#drawer').scrollTop : 0;
  if (skills.isSkillsDrawerOpen()) skills.closeSkillsDrawer();
  S.drawerId = id; const d = $('#drawer'); d.dataset.sig = sig(i);
  const working = i.enrich === 'pending' || i.enrich === 'running';
  d.innerHTML = `<button class="ghost icon dr-close" data-a="close" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    <div class="dr-shot">${i.shot ? `<img src="${esc(i.shot)}" alt="" draggable="false">` : `<div class="${working ? 'shimmer' : ''}" style="height:100%"></div>`}</div>
    <div class="dr-body">
      <h2>${esc(i.title)}</h2><div class="dr-url">${esc(i.url)}</div>
      ${i.description ? `<p class="dr-desc">${esc(i.description)}</p>` : ''}
      ${working ? `<div class="status"><span class="spin"></span>Still capturing…</div>` : ''}
      ${i.error && !working ? `<div class="status">⚠ ${esc(i.error)}</div>` : ''}
      ${i.palette.length ? `<div class="sec"><h4>Palette ${i.theme ? `· ${i.theme}` : ''}</h4><div class="swatches">${i.palette.map(p => `<button class="sw" data-hex="${p.hex}" title="Click to copy"><i style="background:${p.hex}"></i><span>${p.hex}</span></button>`).join('')}</div></div>` : ''}
      ${i.fonts.length ? `<div class="sec"><h4>Fonts</h4>${i.fonts.map(f => `<div class="fontrow"><b>${esc(f.family)}</b><span>${esc(f.role)}${f.custom ? '' : ' · system'}</span></div>`).join('')}</div>` : ''}
      <div class="sec"><h4>Tags</h4><div class="tagedit" id="tagedit">${i.tags.map(t => `<span class="tag" data-rm="${esc(t)}">${esc(t)} ✕</span>`).join('')}</div><input class="tin" id="taginput" placeholder="Add a tag, press Enter (e.g. serif, bento, hero)"></div>
      <div class="sec"><h4>Note</h4><textarea id="noteinput" rows="4" placeholder="What do you like about it?">${esc(i.note)}</textarea></div>
      <div class="btnrow"><button class="btn solid" data-a="visit">Open site ↗</button><button class="btn" data-a="shot">View &amp; snip</button><button class="btn" data-a="${i.favourite ? 'unstar' : 'star'}">${i.favourite ? '★ Favourited' : '☆ Favourite'}</button><button class="btn" data-a="retry">Re-capture</button><button class="btn danger" data-a="del">Delete</button></div>
    </div>`;
  d.hidden = false; $('#scrim').hidden = false; d.scrollTop = prev;
  tips.hide();
  d.onclick = async e => {
    const t = e.target.closest('[data-a],[data-hex],[data-rm]'); if (!t) return;
    if (t.dataset.a === 'close') closeDrawer();
    else if (t.dataset.a === 'visit') openSite(i.url);
    else if (t.dataset.a === 'star') { const r = await api(`/items/${id}`, 'PATCH', { favourite: true }); Object.assign(i, r.item); await loadItems(); openDrawer(id, true); }
    else if (t.dataset.a === 'unstar') { const r = await api(`/items/${id}`, 'PATCH', { favourite: false }); Object.assign(i, r.item); await loadItems(); openDrawer(id, true); }
    else if (t.dataset.a === 'shot') { closeDrawer(); openShotOverlay(i); }
    else if (t.dataset.a === 'retry') { await api(`/items/${id}/retry`, 'POST'); toast('Capturing again…'); await loadItems(); }
    else if (t.dataset.a === 'del') { if (t.dataset.sure) { await api(`/items/${id}`, 'DELETE'); closeDrawer(); toast('Deleted'); loadItems(); } else { t.dataset.sure = 1; t.textContent = 'Really delete?'; setTimeout(() => { t.dataset.sure = ''; t.textContent = 'Delete'; }, 3000); } }
    else if (t.dataset.hex) { navigator.clipboard.writeText(t.dataset.hex).then(() => toast(`Copied <code>${t.dataset.hex}</code>`, 1500)); }
    else if (t.dataset.rm) { const tags = i.tags.filter(x => x !== t.dataset.rm); const r = await api(`/items/${id}`, 'PATCH', { tags }); Object.assign(i, r.item); await loadItems(); openDrawer(id, true); }
  };
  $('#taginput').onkeydown = async e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); const v = e.target.value.trim().replace(/,$/, ''); if (!v) return; const tags = [...new Set([...i.tags, ...v.split(',').map(s => s.trim())])]; const r = await api(`/items/${id}`, 'PATCH', { tags }); Object.assign(i, r.item); await loadItems(); openDrawer(id, true); $('#taginput').focus(); } e.stopPropagation(); };
  $('#noteinput').onblur = async e => { if (e.target.value !== i.note) { const r = await api(`/items/${id}`, 'PATCH', { note: e.target.value }); Object.assign(i, r.item); renderBoard(); } };
  $('#noteinput').onkeydown = e => e.stopPropagation();
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || isSnipping()) return;
  if (skills.isModalOpen()) { skills.closeModal(); e.stopImmediatePropagation(); return; }
  if (skills.isSkillsDrawerOpen()) { skills.closeSkillsDrawer(); e.stopImmediatePropagation(); return; }
  if (S.drawerId && !String(S.drawerId).startsWith('snip:')) { closeDrawer(); return; }
  const tg = e.target;
  const editable = tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT' || tg.isContentEditable);
  if (S.drawerId || !$('#live-overlay')?.hidden || editable || isSnipping()) return;
  if (skills.isSelecting()) skills.exitSelectMode();
});

// ---------- export ----------
$('#btn-export').onclick = async () => {
  try {
    const r = await api('/export', 'POST');
    toast(`Downloaded <code>${esc(r.filename)}</code> (${r.count} sites${r.snips ? ` · ${r.snips} snips` : ''})`, 6000);
  } catch (e) { toast('Export failed: ' + esc(e.message)); }
};

// ---------- Discover ----------
async function loadDeck(keep) {
  const r = await api('/queue?limit=6'); S.counts = r.counts; renderCounts();
  const cur = keep && S.deck[0] ? S.deck[0].id : null;
  S.deck = r.items; renderDeck(cur !== (S.deck[0] && S.deck[0].id)); schedulePollDiscover();
}
let dPoll;
// Poll only while Discover is visible and a find, a capture, or a visible card is still in flight.
function schedulePollDiscover() {
  clearTimeout(dPoll);
  const finderRunning = !!(S.counts.finder && S.counts.finder.running);
  const enriching = S.deck.slice(0, 3).some(i => i.enrich === 'pending' || i.enrich === 'running');
  const need = S.tab === 'discover' && (finderRunning || S.counts.working || enriching);
  if (need && !document.hidden) dPoll = setTimeout(() => refreshDeck(), 2500);
}
async function refreshDeck() {
  if (S.tab !== 'discover' || S.busy) return schedulePollDiscover();
  const r = await api('/queue?limit=6'); S.counts = r.counts; renderCounts();
  const topId = S.deck[0] && S.deck[0].id;
  if (!S.deck.length || (r.items[0] && r.items[0].id !== topId)) { S.deck = r.items; renderDeck(true); }
  else {
    S.deck = r.items; const top = S.deck[0]; if (top && top.shot && !$('#deck .dcard.front .shotfull img') && S.mode === 'shot') renderDeck(true); updateSub();
  }
  schedulePollDiscover();
}
function updateSub() {
  const f = S.counts.finder || {}; const n = S.counts.queued || 0;
  const next = f.running ? `${n} in the queue · looking for more sites…` : `${n} sites waiting${f.finishedAt ? ' · refilled ' + ago(f.finishedAt) : ''}`;
  const el = $('#dv-sub');
  if (el.textContent === next) return;
  el.textContent = next;
  tips.reposition();
}
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };

function topCardHTML(i) {
  const fav = i.favicon ? `<img src="${esc(i.favicon)}" alt="" draggable="false">` : esc((i.host || '?')[0].toUpperCase());
  return `<div class="grip"></div>
  <div class="dbar" id="dbar"><span class="fav">${fav}</span><div class="t"><b>${esc(i.title || i.host)}</b><span>${esc(i.host)}</span></div>
    <span class="src">${esc(i.source || '')}</span>
    <button class="ghost" id="dc-snip" title="Snip a detail (S)">Snip</button>
    <button class="ghost" id="dc-open">Open ↗</button></div>
  <div class="dbody" id="dbody"></div>
  <div class="stamp s-yes">SAVE</div><div class="stamp s-no">SKIP</div><div class="stamp s-star">★ SUPER</div>`;
}
function renderDeck(reloadFrame = true) {
  updateSub();
  const deck = $('#deck'); const [top, b1, b2] = S.deck;
  if (!top) {
    const f = S.counts.finder || {};
    deck.innerHTML = `<div class="dv-empty"><div class="empty-art" style="margin:auto"></div><h2>${f.running || S.counts.working ? 'Finding good sites…' : 'You’ve seen everything — for now'}</h2><p>${f.running ? 'Checking the design galleries.' : 'New sites are fetched when you press “Find more sites”.'}</p></div>`;
    setControls(false); return;
  }
  setControls(true);
  if (!reloadFrame && $('#deck .dcard.front')) return;
  deck.innerHTML = (b2 ? `<div class="dcard back b2"></div>` : '') + (b1 ? `<div class="dcard back b1"></div>` : '') + `<div class="dcard front" data-id="${top.id}">${topCardHTML(top)}</div>`;
  mountBody(top); bindDrag();
}
function setControls(on) { document.querySelectorAll('.ctl').forEach(b => b.disabled = !on && b.id !== 'c-undo'); $('#c-undo').disabled = !S.history.length; }
function mountBody(item) { showShot(item); }
function showShot(item) {
  const body = $('#dbody'); if (!body) return;
  body.innerHTML = item.shot
    ? `<div class="shotfull"><img src="${esc(item.shot)}" alt="" draggable="false"></div>`
    : `<div class="shimmer" style="position:absolute;inset:0"></div><div class="loadnote"><span class="spin"></span>Screenshot is still being captured…</div>`;
}
document.addEventListener('click', e => {
  if (e.target.closest('#dc-open') && S.deck[0]) openSite(S.deck[0].url);
});

// swipe mechanics
let drag = null;
function bindDrag() {
  const card = $('#deck .dcard.front'); if (!card) return;
  const start = e => {
    if (S.busy || isSnipping() || e.button !== 0) return;
    if (e.target.closest('button, a, input, textarea')) return;
    const shot = e.target.closest('.shotfull');
    if (shot && shot.scrollHeight > shot.clientHeight && e.offsetX > shot.clientWidth) return;
    e.preventDefault();
    drag = { x: e.clientX, y: e.clientY, dx: 0, dy: 0, el: card };
    card.setPointerCapture?.(e.pointerId);
    card.style.transition = 'none';
  };
  card.addEventListener('pointerdown', start);
  card.addEventListener('pointermove', e => { if (!drag) return; drag.dx = e.clientX - drag.x; drag.dy = e.clientY - drag.y; paintDrag(drag.dx, drag.dy); });
  const end = () => { if (!drag) return; const { dx, dy } = drag; drag = null; card.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1)';
    if (dx > 150) swipe('right'); else if (dx < -150) swipe('left'); else if (dy < -150 && Math.abs(dx) < 150) swipe('up'); else { card.style.transform = ''; stamps(0, 0); } };
  card.addEventListener('pointerup', end); card.addEventListener('pointercancel', end);
  card.addEventListener('dragstart', e => e.preventDefault());
}
function stamps(dx, dy) {
  const c = $('#deck .dcard.front'); if (!c) return; const k = v => Math.max(0, Math.min(1, v / 150));
  $('.s-yes', c).style.opacity = dx > 0 ? k(dx) : 0; $('.s-no', c).style.opacity = dx < 0 ? k(-dx) : 0; $('.s-star', c).style.opacity = dy < 0 && Math.abs(dx) < 120 ? k(-dy) : 0;
}
function paintDrag(dx, dy) { const c = $('#deck .dcard.front'); c.style.transform = `translate(${dx}px,${dy}px) rotate(${dx / 40}deg)`; stamps(dx, dy); }

async function swipe(dir) {
  if (isSnipping() || S.busy || !S.deck.length) return; const item = S.deck[0]; S.busy = true;
  const card = $('#deck .dcard.front'); card.style.transition = 'transform .32s cubic-bezier(.5,0,.8,.4),opacity .32s';
  const w = innerWidth;
  if (dir === 'right') { card.style.transform = `translate(${w}px,40px) rotate(18deg)`; $('.s-yes', card).style.opacity = 1; }
  if (dir === 'left') { card.style.transform = `translate(${-w}px,40px) rotate(-18deg)`; $('.s-no', card).style.opacity = 1; }
  if (dir === 'up') { card.style.transform = `translate(0,${-innerHeight}px) scale(.9)`; $('.s-star', card).style.opacity = 1; }
  card.style.opacity = 0.2;
  const body = { state: dir === 'left' ? 'discarded' : 'saved', favourite: dir === 'up' };
  api(`/items/${item.id}/state`, 'POST', body).then(r => { S.counts = r.counts; renderCounts(); }).catch(() => toast('Couldn’t record that swipe'));
  S.history.push({ item, dir });
  if (S.history.length > 30) S.history.shift();
  setTimeout(async () => {
    S.deck.shift(); S.busy = false; renderDeck(true);
    if (S.deck.length < 4) { try { const r = await api('/queue?limit=6'); const ids = new Set(S.deck.map(x => x.id)); const hist = new Set(S.history.map(h => h.item.id)); S.deck = [...S.deck, ...r.items.filter(x => !ids.has(x.id) && !hist.has(x.id))]; if (S.deck.length) renderDeck(false); S.counts = r.counts; renderCounts(); schedulePollDiscover(); } catch {} }
  }, 300);
  if (dir === 'right') toast(`Saved <b>${esc(item.host)}</b>`, 1600); if (dir === 'up') toast(`★ Super liked <b>${esc(item.host)}</b>`, 1800);
}
async function undo() {
  if (S.busy || !S.history.length) return; const { item, dir } = S.history.pop(); S.busy = true;
  try { const r = await api(`/items/${item.id}/state`, 'POST', { state: 'queued' }); S.counts = r.counts; renderCounts(); } catch { toast('Couldn’t undo'); S.history.push({ item, dir }); S.busy = false; return; }
  S.deck = [item, ...S.deck.filter(x => x.id !== item.id)]; S.busy = false; renderDeck(true);
  toast(`Undid ${dir === 'left' ? 'skip' : dir === 'up' ? 'super like' : 'save'} · ${esc(item.host)}`, 1800);
}
$('#c-no').onclick = () => swipe('left'); $('#c-yes').onclick = () => swipe('right'); $('#c-star').onclick = () => swipe('up'); $('#c-undo').onclick = undo;
$('#btn-find').onclick = async () => {
  const btn = $('#btn-find');
  S.counts.finder = { ...(S.counts.finder || {}), running: true };
  updateSub();
  btn.disabled = true;
  try {
    const r = await api('/finder/run', 'POST');
    if (r && r.counts) S.counts = r.counts;
    await loadDeck(true);
    toast(r.added > 0 ? `Added ${r.added} new sites` : 'Queue is already up to date');
  } catch (e) {
    S.counts.finder = { ...(S.counts.finder || {}), running: false };
    updateSub();
    toast('Couldn’t look for sites: ' + esc(e.message));
  } finally {
    btn.disabled = false;
  }
};

function handleKey(k) {
  if (isSnipping()) return;
  if (S.tab !== 'discover') return;
  if (k === 'ArrowLeft') swipe('left'); else if (k === 'ArrowRight') swipe('right'); else if (k === 'ArrowUp') swipe('up');
  $('#c-undo').disabled = !S.history.length;
}
document.addEventListener('keydown', e => {
  if (handleSnipKey(e)) return;
  if (S.tab !== 'discover' || S.drawerId) return; const tg = e.target; if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA')) return;
  if (['ArrowLeft', 'ArrowRight', 'ArrowUp'].includes(e.key)) { e.preventDefault(); handleKey(e.key); }
  else if (e.key.toLowerCase() === 'z' || e.key === 'Backspace') { e.preventDefault(); undo(); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { skills.checkActiveJob(); S.tab === 'saved' ? loadItems() : S.tab === 'snips' ? loadSnips() : refreshDeck(); } });

function syncSelectButton() {
  const b = $('#btn-select-skill');
  const on = skills.isSelecting();
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.textContent = on ? 'Done selecting' : 'Select for skill';
  $('#view-saved').classList.toggle('selecting', on);
}
$('#btn-select-skill').onclick = () => { skills.isSelecting() ? skills.exitSelectMode() : skills.enterSelectMode(); };
$('#snip-groups').addEventListener('click', () => { if (skills.isSkillsDrawerOpen()) skills.closeSkillsDrawer(); }, true);
$('#btn-skills').onclick = () => {
  $('#drawer').hidden = true; S.drawerId = null; $('#scrim').hidden = true;
  skills.openSkillsDrawer();
  tips.hide();
};

let storageReady = false;
try {
  const store = await openStore();
  ({ api, downloadSnip, downloadSkillZip, geminiKeyStore } = createClientApi({ store }));
  storageReady = true;
} catch {
  toast('This browser blocked local storage (private mode?). Design Board keeps your board on this device, so it needs storage to open.');
}
if (storageReady) {
  initSnip({ api, esc, toast, S, $, openSite, refreshTabCounts: renderCounts, downloadSnip });
  skills = initSkills({
    api, esc, toast, S, $,
    getVisibleItems: () => S.items.filter(matches),
    onSelectionChange: () => { syncCardSelection(); syncSelectButton(); },
    downloadSkillZip,
    geminiKeyStore,
  });
  skills.checkActiveJob();
  const initial = (location.hash || '').replace('#', '');
  loadItems().then(() => {
    if (initial === 'discover' || initial === 'snips') setTab(initial);
    else requestAnimationFrame(() => tips.showForTab(S.tab));
  });
  refreshCounts();
}
