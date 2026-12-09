const MAX_FONTS = 6;

const decode = (s) => String(s || '')
  .replace(/&amp;/g, '&')
  .replace(/&#0?39;|&apos;/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&#x27;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/\s+/g, ' ')
  .trim();

function absUrl(value, base) {
  if (!value) return '';
  try { return new URL(value, base).toString(); } catch { return ''; }
}

export function parseMeta(html, base) {
  const source = String(html || '');
  const get = (re) => {
    const m = source.match(re);
    return m ? decode(m[1]) : '';
  };
  const metaTag = (name) => {
    for (const m of source.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = m[0];
      const nm = (tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1];
      if (nm && nm.toLowerCase() === name) {
        const c = (tag.match(/content\s*=\s*"([^"]*)"/i) || tag.match(/content\s*=\s*'([^']*)'/i) || [])[1];
        if (c) return decode(c);
      }
    }
    return '';
  };
  const icons = [];
  for (const m of source.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = (tag.match(/rel\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
    if (!/icon/i.test(rel)) continue;
    const href = (tag.match(/href\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (!href) continue;
    const sizes = (tag.match(/sizes\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
    icons.push({ href: absUrl(decode(href), base), sizes, rel });
  }
  const og = metaTag('og:image') || metaTag('twitter:image');
  return {
    title: get(/<title[^>]*>([\s\S]*?)<\/title>/i) || metaTag('og:title'),
    description: metaTag('description') || metaTag('og:description') || metaTag('twitter:description'),
    siteName: metaTag('og:site_name'),
    ogImage: og ? absUrl(og, base) : '',
    icons,
  };
}

export function pickIcons(icons, base) {
  const score = (icon) => {
    const size = parseInt((String(icon?.sizes || '').match(/(\d+)x/) || [])[1] || '0', 10);
    return (/apple-touch/i.test(icon?.rel || '') ? 1000 : 0)
      + (/svg/i.test(icon?.href || '') ? 600 : 0)
      + Math.min(Number.isFinite(size) ? size : 0, 512);
  };
  const list = [...(icons || [])].filter((icon) => icon && icon.href).sort((a, b) => score(b) - score(a));
  try { list.push({ href: new URL('/favicon.ico', base).toString() }); } catch { /* base is not a URL */ }
  return list.map((icon) => icon.href);
}

function attr(tag, name) {
  const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const m = tag.match(re);
  if (!m) return '';
  return decode(m[2] ?? m[3] ?? m[4] ?? '');
}

function familyToken(raw) {
  return String(raw || '').split(':')[0].replace(/\+/g, ' ').replace(/^['"]|['"]$/g, '').trim();
}

function familiesFromStylesheet(url) {
  let u;
  try { u = new URL(url, 'https://example.invalid/'); } catch { return { kind: '', names: [] }; }
  const host = u.hostname.replace(/\.+$/g, '').toLowerCase();
  const path = u.pathname.replace(/\/+$/g, '');
  if (host === 'fonts.googleapis.com' || host === 'fonts.bunny.net') {
    const names = [];
    if (path === '/css2') {
      for (const family of u.searchParams.getAll('family')) {
        const name = familyToken(family);
        if (name) names.push(name);
      }
    } else if (path === '/css') {
      for (const part of String(u.searchParams.get('family') || '').split('|')) {
        const name = familyToken(part);
        if (name) names.push(name);
      }
    }
    return { kind: 'webfont', names };
  }
  if (host === 'use.typekit.net' || host === 'p.typekit.net' || host.endsWith('.typekit.net')) {
    return { kind: 'typekit', names: ['Typekit'] };
  }
  return { kind: '', names: [] };
}

function familiesFromFontFace(css) {
  const names = [];
  for (const block of String(css || '').matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
    const decl = block[1].match(/font-family\s*:\s*([^;]+)/i);
    if (!decl) continue;
    const name = decl[1].split(',')[0].trim().replace(/^['"]|['"]$/g, '').trim();
    if (name) names.push(name);
  }
  return names;
}

export function extractDeclaredFonts(html) {
  const out = [];
  const seen = new Set();
  const add = (family, role, custom) => {
    const clean = String(family || '').replace(/\s+/g, ' ').trim();
    if (!clean || out.length >= MAX_FONTS) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ family: clean, role, custom });
  };
  const re = /<link\b[^>]*>|<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  for (const m of String(html || '').matchAll(re)) {
    if (/^<style/i.test(m[0])) {
      for (const name of familiesFromFontFace(m[1] || '')) add(name, 'face', true);
    } else {
      const href = attr(m[0], 'href');
      if (!href) continue;
      const found = familiesFromStylesheet(href);
      const custom = found.kind === 'typekit';
      const role = found.kind === 'typekit' ? 'typekit' : 'webfont';
      for (const name of found.names) add(name, role, custom);
    }
    if (out.length >= MAX_FONTS) break;
  }
  return out;
}
