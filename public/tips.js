export const TIPS_STORAGE_KEY = 'db-tips-v1';

// Edit this copy in one place. `anchor` is the element the card points at.
export const TIPS = {
  saved: {
    step: '1 / 3 · Saved',
    title: 'Save sites you love',
    body: 'Paste any URL here (or anywhere on the page) to save it. Design Board grabs a screenshot, pulls its colours and fonts, and keeps everything privately in your browser.',
    anchor: '#paste-form',
    placement: 'bottom-end', // prefers below/right of anchor without covering the input
  },
  discover: {
    step: '2 / 3 · Discover',
    title: 'Swipe through curated sites',
    body: 'Browse hand-picked sites as screenshots. Use ← to skip, → to save, ↑ to super like, or press S to snip a detail straight off the card.',
    anchor: '#controls',
    placement: 'top-end', // prefers above/beside controls or bottom-right corner without covering deck/buttons
  },
  snips: {
    step: '3 / 3 · Snips',
    title: 'Clip visual details',
    body: 'Snips are cropped pieces of websites — logos, buttons, headings — grouped into collections. Remove backgrounds right in your browser and download transparent PNGs.',
    anchor: '#view-snips .dv-head',
    placement: 'bottom-end',
  },
};

const EMPTY_STATE = { seen: {}, dismissedAll: false };
const GAP = 14;

function emptyState() {
  return { seen: {}, dismissedAll: false };
}

function safeStorage(storage) {
  if (storage !== undefined) return storage;
  try { return globalThis.localStorage; } catch { return null; }
}

function seenFrom(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const seen = {};
  if (src.saved) seen.saved = true;
  if (src.discover) seen.discover = true;
  if (src.snips) seen.snips = true;
  return seen;
}

export function loadTipState(storage) {
  try {
    const store = safeStorage(storage);
    if (!store || typeof store.getItem !== 'function') return emptyState();
    const raw = store.getItem(TIPS_STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyState();
    return { seen: seenFrom(parsed.seen), dismissedAll: !!parsed.dismissedAll };
  } catch {
    return emptyState();
  }
}

export function saveTipState(state, storage) {
  try {
    const store = safeStorage(storage);
    if (!store || typeof store.setItem !== 'function') return false;
    const payload = { seen: seenFrom(state && state.seen) };
    if (state && state.dismissedAll) payload.dismissedAll = true;
    store.setItem(TIPS_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function shouldShowTip(tab, state, { force = false, obscured = false } = {}) {
  if (!tab || !TIPS[tab]) return false;
  if (obscured) return false;
  if (force) return true;
  const current = state && typeof state === 'object' ? state : EMPTY_STATE;
  if (current.dismissedAll) return false;
  if (current.seen && current.seen[tab]) return false;
  return true;
}

function finite(n, fallback) {
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = finite(rect.left, finite(rect.x, NaN));
  const top = finite(rect.top, finite(rect.y, NaN));
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  const width = finite(rect.width, Number.isFinite(rect.right) ? rect.right - left : NaN);
  const height = finite(rect.height, Number.isFinite(rect.bottom) ? rect.bottom - top : NaN);
  if (!(width > 0) || !(height > 0)) return null;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function measureEl(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  if (el.hidden) return null;
  try {
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return null;
  } catch { /* detached or cross-window */ }
  return normalizeRect(el.getBoundingClientRect());
}

function clamp(n, min, max) {
  if (!(max > min)) return min;
  return Math.min(max, Math.max(min, n));
}

function overlapArea(a, b) {
  if (!a || !b) return 0;
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (w <= 0 || h <= 0) return 0;
  return w * h;
}

function box(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function pickAnchor({ anchorRect, anchor, doc, tab }) {
  const given = normalizeRect(anchorRect);
  if (given) return given;
  const measured = measureEl(anchor);
  if (measured) return measured;
  if (doc && tab && typeof doc.querySelector === 'function') {
    const view = measureEl(doc.querySelector(`#view-${tab}`));
    if (view) return view;
  }
  return null;
}

function candidatePoints(anchor, placement, tipWidth, tipHeight, gap, maxLeft) {
  const points = [];
  const add = (left, top) => points.push({ left, top });
  if (!anchor) return points;
  const above = anchor.top - tipHeight - gap;
  const below = anchor.bottom + gap;
  const midY = anchor.top + anchor.height / 2 - tipHeight / 2;
  if (placement === 'top-end') {
    // Beside the controls, top-aligned, so the card sits next to the buttons and below the stage
    // instead of covering the deck. Right-edge and above-the-anchor points are fallbacks.
    add(anchor.right + gap, anchor.top);
    add(anchor.left - tipWidth - gap, anchor.top);
    add(maxLeft, anchor.top);
    add(anchor.right + gap, below);
    add(maxLeft, below);
    add(maxLeft, midY);
    add(anchor.right + gap, midY);
    add(anchor.left - tipWidth - gap, midY);
    add(anchor.right - tipWidth, above);
    add(anchor.left + anchor.width / 2 - tipWidth / 2, above);
    add(anchor.left, above);
    add(anchor.right - tipWidth, below);
  } else {
    add(anchor.right - tipWidth, below);
    add(anchor.left + anchor.width / 2 - tipWidth / 2, below);
    add(anchor.left, below);
    add(anchor.right + gap, anchor.top);
    add(anchor.left - tipWidth - gap, anchor.top);
    add(anchor.right - tipWidth, above);
  }
  return points;
}

function arrowFor(tip, anchor) {
  if (!anchor) return 'none';
  const fullyBelow = tip.top >= anchor.bottom - 1;
  const fullyAbove = tip.bottom <= anchor.top + 1;
  const fullyRight = tip.left >= anchor.right - 1;
  const fullyLeft = tip.right <= anchor.left + 1;
  if (fullyBelow && !fullyLeft && !fullyRight) return 'top';
  if (fullyAbove && !fullyLeft && !fullyRight) return 'bottom';
  if (fullyRight && !fullyAbove && !fullyBelow) return 'left';
  if (fullyLeft && !fullyAbove && !fullyBelow) return 'right';
  const dx = (anchor.left + anchor.width / 2) - (tip.left + tip.width / 2);
  const dy = (anchor.top + anchor.height / 2) - (tip.top + tip.height / 2);
  if ((fullyRight || fullyLeft) && Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  if ((fullyAbove || fullyBelow) && Math.abs(dy) >= Math.abs(dx)) return dy < 0 ? 'top' : 'bottom';
  if (Math.abs(dx) > Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return dy < 0 ? 'top' : 'bottom';
}

function arrowOffset(tip, anchor, arrow) {
  const size = 12;
  const inset = 22;
  if (!anchor || arrow === 'none') return { x: 28, y: 24 };
  if (arrow === 'top' || arrow === 'bottom') {
    const x = clamp(anchor.left + anchor.width / 2 - tip.left - size / 2, inset, Math.max(inset, tip.width - inset - size));
    return { x, y: 24 };
  }
  const y = clamp(anchor.top + anchor.height / 2 - tip.top - size / 2, inset, Math.max(inset, tip.height - inset - size));
  return { x: 28, y };
}

export function computeTipPosition({
  anchor = null,
  anchorRect = null,
  tab = '',
  doc = null,
  tipWidth = 320,
  tipHeight = 180,
  viewport = { width: 1280, height: 800 },
  placement = 'bottom-end',
  margin = 12,
  gap = GAP,
  obstacles = [],
} = {}) {
  const vw = Math.max(1, finite(viewport && viewport.width, 1280));
  const vh = Math.max(1, finite(viewport && viewport.height, 800));
  const tw = Math.max(1, finite(tipWidth, 320));
  const th = Math.max(1, finite(tipHeight, 180));
  const m = Math.max(0, finite(margin, 12));
  const g = Math.max(0, finite(gap, GAP));
  const maxLeft = Math.max(m, vw - tw - m);
  const maxTop = Math.max(m, vh - th - m);
  const target = pickAnchor({ anchorRect, anchor, doc, tab });
  const blocks = [];
  for (const obstacle of obstacles || []) {
    const rect = normalizeRect(obstacle);
    if (rect) blocks.push(rect);
  }
  const points = candidatePoints(target, placement, tw, th, g, maxLeft);
  points.push({ left: maxLeft, top: maxTop });
  points.push({ left: m, top: maxTop });
  points.push({ left: maxLeft, top: m });
  points.push({ left: m, top: m });

  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const left = clamp(points[i].left, m, maxLeft);
    const top = clamp(points[i].top, m, maxTop);
    const tip = box(left, top, tw, th);
    let score = i * 100;
    if (target) {
      const area = overlapArea(tip, target);
      if (area > 0) score += 1000000 + area;
      const dx = (tip.left + tip.width / 2) - (target.left + target.width / 2);
      const dy = (tip.top + tip.height / 2) - (target.top + target.height / 2);
      score += Math.hypot(dx, dy) * 0.01;
    }
    for (const block of blocks) {
      const area = overlapArea(tip, block);
      if (area > 0) score += 1000000 + area;
    }
    if (score < bestScore) {
      bestScore = score;
      best = tip;
    }
  }

  const arrow = arrowFor(best, target);
  const along = arrowOffset(best, target, arrow);
  return {
    left: Math.round(best.left),
    top: Math.round(best.top),
    arrow,
    arrowX: Math.round(along.x),
    arrowY: Math.round(along.y),
  };
}

const OBSTACLE_SELECTORS = [
  '#paste-form',
  '#paste',
  '#paste-form button',
  '.tabs',
  '.tab',
  '#deck',
  '#filters',
  '#controls .ctl',
  '#dbar',
  '#btn-select-skill',
  '#btn-find',
  '#dc-snip',
  '#dc-open',
];

function obstacleRects(doc, anchorEl) {
  const rects = [];
  if (!doc || typeof doc.querySelectorAll !== 'function') return rects;
  for (const sel of OBSTACLE_SELECTORS) {
    const nodes = doc.querySelectorAll(sel);
    for (const node of nodes) {
      if (node === anchorEl) continue;
      const rect = measureEl(node);
      if (rect) rects.push(rect);
    }
  }
  return rects;
}

export function initTips({ storage, isObscured = () => false, doc = globalThis.document, win = globalThis.window } = {}) {
  const store = safeStorage(storage);
  const noop = {
    showForTab() {},
    hide() {},
    dismissCurrent() {},
    dismissAll() {},
    reposition() {},
    getCurrentTab() { return null; },
    isVisible() { return false; },
  };
  if (!doc || !win || typeof doc.createElement !== 'function' || !doc.body) return noop;

  let state = loadTipState(store);
  let currentTab = null;
  let visible = false;
  let el = null;
  let raf = 0;

  function obscured() {
    try { return !!isObscured(); } catch { return false; }
  }

  function ensure() {
    if (el && el.isConnected) return el;
    el = doc.getElementById('tip-pop');
    if (el) return el;
    el = doc.createElement('aside');
    el.id = 'tip-pop';
    el.className = 'tip-pop';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-atomic', 'true');
    el.hidden = true;
    el.innerHTML = `<span class="tip-arrow" aria-hidden="true"></span>
      <div class="tip-top">
        <span class="tip-step"></span>
        <button type="button" class="tip-close" data-tip-act="close" aria-label="Close tip">✕</button>
      </div>
      <h3></h3>
      <p></p>
      <div class="tip-actions">
        <button type="button" class="tip-got" data-tip-act="got-it">Got it</button>
        <button type="button" class="tip-skip" data-tip-act="skip">Skip tips</button>
      </div>`;
    el.addEventListener('click', (event) => {
      const btn = event.target && event.target.closest ? event.target.closest('[data-tip-act]') : null;
      if (!btn || !el.contains(btn)) return;
      const act = btn.getAttribute('data-tip-act');
      if (act === 'skip') dismissAll();
      else if (act === 'got-it' || act === 'close') dismissCurrent();
    });
    el.addEventListener('animationend', (event) => {
      if (event.animationName === 'tip-in') el.classList.remove('tip-pop-in');
    });
    doc.body.append(el);
    return el;
  }

  function hide() {
    visible = false;
    currentTab = null;
    if (!el) return;
    el.classList.remove('is-on', 'tip-pop-in');
    el.hidden = true;
  }

  function dismissCurrent() {
    if (currentTab && TIPS[currentTab]) {
      state = { seen: { ...state.seen, [currentTab]: true }, dismissedAll: !!state.dismissedAll };
      saveTipState(state, store);
    }
    hide();
  }

  function dismissAll() {
    state = { seen: { ...state.seen }, dismissedAll: true };
    saveTipState(state, store);
    hide();
  }

  function fill(tab) {
    const tip = TIPS[tab];
    const node = ensure();
    node.dataset.tab = tab;
    node.querySelector('.tip-step').textContent = tip.step;
    node.querySelector('h3').textContent = tip.title;
    node.querySelector('p').textContent = tip.body;
    return node;
  }

  function measure(node) {
    const wasHidden = node.hidden;
    if (wasHidden) {
      node.classList.add('tip-measure', 'tip-instant');
      node.hidden = false;
    }
    const width = node.offsetWidth || Math.min(320, Math.max(160, win.innerWidth - 24));
    const height = node.offsetHeight || 180;
    if (wasHidden) {
      node.hidden = true;
      node.classList.remove('tip-measure', 'tip-instant');
    }
    return { width, height };
  }

  function clusterRect(el) {
    if (!el || el.id !== 'controls' || typeof el.querySelectorAll !== 'function') return null;
    const kids = [...el.querySelectorAll('.ctl')].map(measureEl).filter(Boolean);
    if (!kids.length) return null;
    const left = Math.min(...kids.map((rect) => rect.left));
    const top = Math.min(...kids.map((rect) => rect.top));
    const right = Math.max(...kids.map((rect) => rect.right));
    const bottom = Math.max(...kids.map((rect) => rect.bottom));
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }

  function place(tab, size) {
    const tip = TIPS[tab];
    const anchor = doc.querySelector(tip.anchor);
    return computeTipPosition({
      anchor,
      anchorRect: clusterRect(anchor),
      tab,
      doc,
      tipWidth: size.width,
      tipHeight: size.height,
      viewport: { width: win.innerWidth, height: win.innerHeight },
      placement: tip.placement,
      margin: 12,
      obstacles: obstacleRects(doc, anchor),
    });
  }

  function applyPosition(node, pos, animate) {
    node.classList.toggle('tip-instant', !animate);
    node.style.left = `${pos.left}px`;
    node.style.top = `${pos.top}px`;
    node.dataset.arrow = pos.arrow || 'none';
    node.style.setProperty('--ax', `${pos.arrowX}px`);
    node.style.setProperty('--ay', `${pos.arrowY}px`);
  }

  function reposition({ animate = false } = {}) {
    if (!visible || !currentTab || !TIPS[currentTab]) return;
    if (obscured()) { hide(); return; }
    const node = fill(currentTab);
    const pos = place(currentTab, measure(node));
    applyPosition(node, pos, animate);
  }

  function showForTab(tab, { force = false } = {}) {
    state = loadTipState(store);
    if (!shouldShowTip(tab, state, { force, obscured: obscured() })) {
      if (visible) hide();
      return;
    }
    if (visible && currentTab === tab) {
      reposition({ animate: false });
      return;
    }
    const moving = visible && !!currentTab && currentTab !== tab;
    currentTab = tab;
    visible = true;
    const node = fill(tab);
    const pos = place(tab, measure(node));
    if (moving) {
      node.classList.remove('tip-instant');
      applyPosition(node, pos, true);
      node.hidden = false;
      node.classList.add('is-on');
      return;
    }
    applyPosition(node, pos, false);
    node.hidden = false;
    node.classList.remove('is-on', 'tip-pop-in');
    if (typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => {
        if (!visible || currentTab !== tab) return;
        node.classList.remove('tip-instant');
        node.classList.add('is-on', 'tip-pop-in');
      });
    } else {
      node.classList.remove('tip-instant');
      node.classList.add('is-on', 'tip-pop-in');
    }
  }

  function schedule() {
    if (raf) return;
    const tick = () => {
      raf = 0;
      if (!visible) return;
      if (obscured()) { hide(); return; }
      reposition({ animate: false });
    };
    if (typeof win.requestAnimationFrame === 'function') raf = win.requestAnimationFrame(tick);
    else tick();
  }

  win.addEventListener('resize', schedule, { passive: true });
  doc.addEventListener('scroll', schedule, { passive: true, capture: true });
  if (doc.fonts && doc.fonts.ready && typeof doc.fonts.ready.then === 'function') {
    doc.fonts.ready.then(() => { if (visible) reposition({ animate: false }); }).catch(() => {});
  }

  return {
    showForTab,
    hide,
    dismissCurrent,
    dismissAll,
    reposition() { reposition({ animate: false }); },
    getCurrentTab() { return visible ? currentTab : null; },
    isVisible() { return !!(visible && el && !el.hidden); },
  };
}
