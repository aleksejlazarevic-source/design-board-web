// Local background removal for snips. Logos, flat graphics, and SVGs are
// handled here in the browser. Photo-like snips use a lazily loaded WASM
// model (public/vendor/photo-nobg.bundle.js), with a flat cutout if that
// model cannot be downloaded or started.

export function downloadUrl(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download.png';
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
}

export function nobgFilename(s, kind = 'nobg') {
  const host = (s.sourceHost || 'snip').replace(/^www\./, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'snip';
  const cat = (s.categoryKey || s.category || 'snip').toString().replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'snip';
  return kind === 'original' ? `${host}-${cat}.png` : `${host}-${cat}-nobg.png`;
}

function loadImage(src) {
  return new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error('decode')); i.crossOrigin = 'anonymous'; i.src = src; });
}

export async function rasterizeSvg(svgText, maxSide = 1024) {
  let text = String(svgText);
  if (!/<svg/i.test(text)) throw new Error('not svg');
  if (!/xmlns=/.test(text)) text = text.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text);
  const img = await loadImage(url);
  let w = img.naturalWidth || 0, h = img.naturalHeight || 0;
  if (!w || !h) { w = 512; h = 512; }
  const scale = Math.min(2, maxSide / Math.max(w, h, 1));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/** Distance to background in a luma-weighted RGB space. */
const dist = (r, g, b, bg) => {
  const dr = r - bg[0], dg = g - bg[1], db = b - bg[2];
  return Math.sqrt(0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
};

/**
 * Detect a flat backdrop from the edges, flood-fill it (and letter holes),
 * feather the outline, and decontaminate residual backdrop colour.
 * Returns { canvas, photoLike, coverage, bg }.
 */
export function removeFlatBackground(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const W = canvas.width, H = canvas.height;
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const edgeIdx = [];
  for (let x = 0; x < W; x++) { edgeIdx.push(x * 4); edgeIdx.push(((H - 1) * W + x) * 4); }
  for (let y = 1; y < H - 1; y++) { edgeIdx.push(y * W * 4); edgeIdx.push((y * W + W - 1) * 4); }
  const bins = new Map();
  let opaqueEdge = 0;
  for (const i of edgeIdx) {
    if (d[i + 3] < 16) continue;
    opaqueEdge++;
    const k = (d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | (d[i + 2] >> 4);
    const e = bins.get(k) || [0, 0, 0, 0];
    e[0]++; e[1] += d[i]; e[2] += d[i + 1]; e[3] += d[i + 2];
    bins.set(k, e);
  }
  if (!opaqueEdge) return { canvas, photoLike: false, coverage: 1, bg: [0, 0, 0], alreadyClear: true };
  let best = null;
  for (const e of bins.values()) if (!best || e[0] > best[0]) best = e;
  const coverage = best[0] / opaqueEdge;
  const bg = [best[1] / best[0], best[2] / best[0], best[3] / best[0]];
  // How consistent are the edges?
  let varSum = 0, nClose = 0;
  for (const i of edgeIdx) {
    if (d[i + 3] < 16) continue;
    const dd = dist(d[i], d[i + 1], d[i + 2], bg);
    if (dd < 40) { varSum += dd * dd; nClose++; }
  }
  const edgeStd = nClose ? Math.sqrt(varSum / nClose) : 40;
  const photoLike = coverage < 0.55 || nClose < opaqueEdge * 0.45;

  const tInner = Math.max(16, Math.min(48, edgeStd * 2.2 + 12));
  const tOuter = tInner + 26;

  // Connected backdrop from the edges, plus enclosed holes of the same colour
  const isBgLoose = (i) => d[i + 3] < 16 || dist(d[i], d[i + 1], d[i + 2], bg) <= tOuter;
  const seen = new Uint8Array(W * H);
  const q = [];
  const push = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const p = y * W + x;
    if (seen[p]) return;
    if (!isBgLoose(p * 4)) return;
    seen[p] = 1; q.push(p);
  };
  for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
  for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }
  for (let qi = 0; qi < q.length; qi++) {
    const p = q[qi], x = p % W, y = (p - x) / W;
    push(x - 1, y); push(x + 1, y); push(x, y - 1); push(x, y + 1);
  }
  // Letter holes: same colour as the backdrop, not yet visited
  for (let p = 0; p < W * H; p++) {
    if (seen[p]) continue;
    const i = p * 4;
    if (d[i + 3] >= 16 && dist(d[i], d[i + 1], d[i + 2], bg) <= tInner) seen[p] = 2;
  }

  const out = ctx.createImageData(W, H);
  const o = out.data;
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
    const dd = dist(r, g, b, bg);
    let alpha;
    if (seen[p] === 1) {
      // connected backdrop: feather by colour distance
      if (dd <= tInner || a < 16) alpha = 0;
      else if (dd >= tOuter) alpha = a / 255;
      else alpha = ((dd - tInner) / (tOuter - tInner)) * (a / 255);
    } else if (seen[p] === 2) {
      alpha = 0;
    } else {
      if (dd <= tInner * 0.5) alpha = 0;
      else if (dd >= tOuter) alpha = a / 255;
      else alpha = ((dd - tInner * 0.5) / (tOuter - tInner * 0.5)) * (a / 255);
    }
    alpha = Math.max(0, Math.min(1, alpha));
    let nr = r, ng = g, nb = b;
    if (alpha > 0.02 && alpha < 0.98) {
      // colour decontamination: take the backdrop out of the fringe
      nr = Math.max(0, Math.min(255, (r - bg[0] * (1 - alpha)) / alpha));
      ng = Math.max(0, Math.min(255, (g - bg[1] * (1 - alpha)) / alpha));
      nb = Math.max(0, Math.min(255, (b - bg[2] * (1 - alpha)) / alpha));
    }
    o[i] = nr; o[i + 1] = ng; o[i + 2] = nb; o[i + 3] = Math.round(alpha * 255);
  }
  const dest = document.createElement('canvas');
  dest.width = W; dest.height = H;
  dest.getContext('2d').putImageData(out, 0, 0);
  return { canvas: dest, photoLike, coverage, bg, tInner };
}

export async function canvasFromUrl(src) {
  const img = await loadImage(src);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth || img.width;
  c.height = img.naturalHeight || img.height;
  c.getContext('2d').drawImage(img, 0, 0);
  return c;
}

function sourceBlob(canvas, src) {
  if (canvas && typeof canvas.toBlob === 'function') {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else fetch(src).then((r) => r.blob()).then(resolve, reject);
      }, 'image/png');
    });
  }
  return fetch(src).then((r) => r.blob());
}

function readBlobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error || new Error('could not read the cutout'));
    fr.readAsDataURL(blob);
  });
}

async function resultToPngDataUrl(result) {
  if (typeof result === 'string') {
    if (/^data:image\//i.test(result)) return result;
    throw new Error('photo removal did not return an image');
  }
  if (result && typeof result.dataUrl === 'string' && /^data:image\//i.test(result.dataUrl)) return result.dataUrl;
  const blob = (typeof Blob === 'function' && result instanceof Blob) ? result : null;
  if (!blob) throw new Error('photo removal did not return an image');
  if (typeof FileReader === 'function') return readBlobAsDataUrl(blob);
  const url = URL.createObjectURL(blob);
  try {
    const c = await canvasFromUrl(url);
    return c.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function runPhotoRemoval(blob, { photoRemover, onProgress }) {
  if (typeof photoRemover === 'function') return photoRemover(blob, { onProgress });
  const mod = await import('./vendor/photo-nobg.bundle.js');
  return mod.removePhotoBackground(blob, { onProgress });
}

/**
 * Pick a method and produce a transparent PNG data URL.
 * kind: 'auto' | 'flat' | 'svg' | 'photo'
 * photoRemover, when passed, replaces the lazy WASM import (used by tests).
 * On any photo-model failure the flat cutout is returned instead.
 */
export async function makeNobg(snip, { kind = 'auto', api, photoRemover, onProgress } = {}) {
  void api;
  const looksLogo = /^(logo|icon|wordmark|favicon|button)$/.test(snip.categoryKey || '') || !!snip.svg;
  if ((kind === 'auto' || kind === 'svg') && snip.svg) {
    try {
      const c = await rasterizeSvg(snip.svg);
      const r = removeFlatBackground(c);
      return { dataUrl: r.canvas.toDataURL('image/png'), method: 'svg', photoLike: false };
    } catch (e) {
      if (kind === 'svg') throw e;
    }
  }
  const src = snip.image;
  if (!src) throw new Error('no image');
  const canvas = await canvasFromUrl(src);
  if (kind !== 'photo') {
    const r = removeFlatBackground(canvas);
    if (kind === 'flat' || (kind === 'auto' && (looksLogo || !r.photoLike))) {
      return { dataUrl: r.canvas.toDataURL('image/png'), method: 'flat', photoLike: r.photoLike, coverage: r.coverage };
    }
  }
  try {
    const blob = await sourceBlob(canvas, src);
    const out = await runPhotoRemoval(blob, { photoRemover, onProgress });
    const dataUrl = await resultToPngDataUrl(out);
    return { dataUrl, method: 'photo' };
  } catch (err) {
    const flat = removeFlatBackground(canvas);
    return { dataUrl: flat.canvas.toDataURL('image/png'), method: 'flat-fallback', fallbackReason: String(err.message || err) };
  }
}
