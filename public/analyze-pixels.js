const hex = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

function rgb2hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

export function hueFamily(h, s, l) {
  if (s < 0.14 || l < 0.08 || l > 0.96) return 'neutral';
  if (h < 15 || h >= 345) return 'red';
  if (h < 42) return 'orange';
  if (h < 68) return 'yellow';
  if (h < 165) return 'green';
  if (h < 200) return 'teal';
  if (h < 255) return 'blue';
  if (h < 295) return 'purple';
  return 'pink';
}

function pixelSource(p) {
  if (!p) return null;
  if (ArrayBuffer.isView(p) || Array.isArray(p)) {
    const n = Math.floor(p.length / 4);
    if (!n) return null;
    return { data: p, n };
  }
  if (!p.data || !(p.w > 0) || !(p.h > 0)) return null;
  return { data: p.data, n: p.w * p.h };
}

export function analyzePixels(p) {
  const src = pixelSource(p);
  if (!src) return null;
  const n = src.n;
  const d = src.data;
  const px = [];
  let lum = 0;
  for (let i = 0; i < n; i++) {
    const r = d[i * 4];
    const g = d[i * 4 + 1];
    const b = d[i * 4 + 2];
    px.push([r, g, b]);
    lum += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  lum /= n;
  const bins = new Map();
  for (const [r, g, b] of px) {
    const k = (r >> 3) << 10 | (g >> 3) << 5 | (b >> 3);
    const e = bins.get(k) || [0, 0, 0, 0];
    e[0] += r; e[1] += g; e[2] += b; e[3]++;
    bins.set(k, e);
  }
  const pts = [...bins.values()].map((e) => ({ c: [e[0] / e[3], e[1] / e[3], e[2] / e[3]], w: e[3] }));
  const dist = (a, b) => {
    const dr = a[0] - b[0];
    const dg = a[1] - b[1];
    const db = a[2] - b[2];
    const rm = (a[0] + b[0]) / 2;
    return (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
  };
  const K = Math.min(10, pts.length);
  let cents = [pts.sort((a, b) => b.w - a.w)[0].c];
  while (cents.length < K) {
    let best = null;
    let bs = -1;
    for (const q of pts) {
      const dm = Math.min(...cents.map((c) => dist(c, q.c)));
      const sc = dm * Math.sqrt(q.w);
      if (sc > bs) { bs = sc; best = q; }
    }
    cents.push(best.c);
  }
  let groups;
  for (let it = 0; it < 8; it++) {
    groups = cents.map(() => ({ s: [0, 0, 0], w: 0 }));
    for (const q of pts) {
      let bi = 0;
      let bd = Infinity;
      cents.forEach((c, i) => {
        const dd = dist(c, q.c);
        if (dd < bd) { bd = dd; bi = i; }
      });
      const g = groups[bi];
      g.s[0] += q.c[0] * q.w;
      g.s[1] += q.c[1] * q.w;
      g.s[2] += q.c[2] * q.w;
      g.w += q.w;
    }
    cents = groups.map((g, i) => (g.w ? [g.s[0] / g.w, g.s[1] / g.w, g.s[2] / g.w] : cents[i]));
  }
  const cl = groups.map((g, i) => ({ c: cents[i], share: g.w / n })).filter((g) => g.share > 0.004);
  cl.sort((a, b) => b.share - a.share);
  const merged = [];
  for (const q of cl) {
    const m = merged.find((x) => dist(x.c, q.c) < 1800);
    if (m) {
      const t = m.share + q.share;
      m.c = m.c.map((v, i) => (v * m.share + q.c[i] * q.share) / t);
      m.share = t;
    } else merged.push({ ...q });
  }
  const info = merged.map((m) => {
    const [h, s, l] = rgb2hsl(...m.c);
    return { ...m, h, s, l, vivid: s * (1 - Math.abs(2 * l - 1)) };
  });
  info.sort((a, b) => b.share - a.share);
  const chosen = info.slice(0, 5);
  const accent = info.filter((x) => x.vivid > 0.28 && x.share > 0.006).sort((a, b) => (b.vivid * Math.sqrt(b.share)) - (a.vivid * Math.sqrt(a.share)))[0];
  if (accent && !chosen.includes(accent)) chosen[chosen.length - 1] = accent;
  chosen.sort((a, b) => b.share - a.share);
  const palette = chosen.map((x) => ({
    hex: hex(...x.c),
    share: +x.share.toFixed(3),
    family: hueFamily(x.h, x.s, x.l),
    accent: x === accent,
  }));
  const families = [...new Set(chosen.filter((x) => x.share > 0.01 || x === accent).map((x) => hueFamily(x.h, x.s, x.l)))];
  const bgc = chosen[0];
  const theme = (bgc ? rgb2hsl(...bgc.c)[2] : lum) < 0.42 ? 'dark' : 'light';
  return { palette, families, theme, lum: +lum.toFixed(3) };
}

function canvasOf(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined' && document.createElement) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    return canvas;
  }
  throw new Error('canvas unavailable');
}

async function decodeImage(blob) {
  if (typeof createImageBitmap === 'function') {
    try { return { source: await createImageBitmap(blob), bitmap: true }; }
    catch { /* fall through to Image */ }
  }
  if (typeof Image !== 'function') throw new Error('could not decode image');
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('could not decode image'));
      img.src = url;
    });
    return { source: img, bitmap: false, url };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export async function analyzeImageBlob(blob) {
  const decoded = await decodeImage(blob);
  try {
    const srcW = decoded.source.width || decoded.source.naturalWidth;
    const srcH = decoded.source.height || decoded.source.naturalHeight;
    if (!srcW || !srcH) return null;
    const w = 120;
    const h = Math.max(1, Math.round(120 * srcH / srcW));
    const canvas = canvasOf(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(decoded.source, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    return analyzePixels({ data, w, h });
  } finally {
    if (decoded.bitmap) decoded.source.close?.();
    if (decoded.url) URL.revokeObjectURL(decoded.url);
  }
}
