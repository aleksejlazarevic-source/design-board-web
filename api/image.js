import { checkSameOrigin, safeFetch, validatePublicUrl } from '../lib/ssrf.mjs';

const RASTER = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const ICON_MIME = new Set(['image/x-icon', 'image/vnd.microsoft.icon']);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const ICO = Buffer.from([0x00, 0x00, 0x01, 0x00]);
const CUR = Buffer.from([0x00, 0x00, 0x02, 0x00]);
const SVG_MAX_BYTES = 200_000;

function hasPrefix(buf, prefix, offset = 0) {
  if (buf.length < offset + prefix.length) return false;
  return buf.subarray(offset, offset + prefix.length).equals(prefix);
}

function mediaType(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw || '').split(';')[0].trim().toLowerCase();
}

function magicOf(buf) {
  if (hasPrefix(buf, PNG)) return 'image/png';
  if (hasPrefix(buf, JPEG)) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 6) {
    const gif = buf.subarray(0, 6).toString('ascii');
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  if (hasPrefix(buf, ICO) || hasPrefix(buf, CUR)) return 'image/x-icon';
  return '';
}

function magicMatches(declared, magic) {
  if (!magic) return false;
  if (declared === magic) return true;
  return ICON_MIME.has(declared) && magic === 'image/x-icon';
}

function classifyImage(buffer, contentType, kind) {
  const declared = mediaType(contentType);
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (declared === 'image/svg+xml') {
    if (kind !== 'icon') return { status: 415, error: 'unsupported media type' };
    if (buf.length > SVG_MAX_BYTES) return { status: 413, error: 'too large' };
    if (!/<svg/i.test(buf.toString('utf8'))) return { status: 415, error: 'unsupported media type' };
    return { mime: 'image/svg+xml' };
  }
  const allowed = kind === 'icon' ? (RASTER.has(declared) || ICON_MIME.has(declared)) : RASTER.has(declared);
  if (!allowed || !magicMatches(declared, magicOf(buf))) {
    return { status: 415, error: 'unsupported media type' };
  }
  return { mime: declared };
}

function firstQuery(value) {
  if (Array.isArray(value)) return value.length ? value[0] : undefined;
  return value;
}

function readImageQuery(req) {
  const query = req?.query && typeof req.query === 'object' ? req.query : null;
  let url = query && Object.prototype.hasOwnProperty.call(query, 'url') ? firstQuery(query.url) : undefined;
  let kind = query && Object.prototype.hasOwnProperty.call(query, 'kind') ? firstQuery(query.kind) : undefined;
  if (url === undefined || kind === undefined) {
    let params;
    try { params = new URL(req?.url || '/', 'http://localhost').searchParams; } catch { params = new URLSearchParams(); }
    if (url === undefined) url = params.get('url');
    if (kind === undefined) kind = params.get('kind');
  }
  return {
    url: url == null ? '' : String(url),
    kind: String(kind ?? '').trim().toLowerCase() === 'icon' ? 'icon' : 'shot',
  };
}

function fetchFailure(err) {
  const code = err?.code;
  const name = err?.name;
  if (code === 'EMAXBYTES') return { status: 413, error: 'too large' };
  if (code === 'ESSRF') return { status: 400, error: 'invalid url' };
  if (code === 'ETIMEOUT' || code === 'ETIMEDOUT' || code === 'EABORTED' || name === 'AbortError') {
    return { status: 504, error: 'timeout' };
  }
  return { status: 502, error: 'upstream error' };
}

function sendJson(res, status, error) {
  res.status(status).json({ error });
}

export function createHandler({
  requestImpl,
  lookupImpl,
  validateImpl,
  assertPublicHostImpl,
  safeFetchImpl = safeFetch,
  timeoutMs = 7500,
} = {}) {
  return async function handler(req, res) {
    if (String(req?.method || '').toUpperCase() !== 'GET') {
      return sendJson(res, 405, 'method not allowed');
    }
    const gate = checkSameOrigin(req, { requireHeader: false });
    if (!gate.ok) return sendJson(res, 403, gate.reason || 'forbidden');

    const { url, kind } = readImageQuery(req);
    const valid = validatePublicUrl(url);
    if (!valid?.url) return sendJson(res, 400, 'invalid url');

    let result;
    try {
      result = await safeFetchImpl(valid.url, {
        timeoutMs,
        maxBytes: kind === 'icon' ? 400_000 : 4_000_000,
        truncateOnMaxBytes: false,
        maxRedirects: 5,
        requestImpl,
        lookupImpl,
        validateImpl,
        assertPublicHostImpl,
      });
    } catch (err) {
      const failed = fetchFailure(err);
      return sendJson(res, failed.status, failed.error);
    }

    if (!result || result.ok !== true) return sendJson(res, 502, 'upstream error');
    if (result.truncated) return sendJson(res, 413, 'too large');

    const sniffed = classifyImage(result.buffer, result.contentType, kind);
    if (!sniffed.mime) return sendJson(res, sniffed.status || 415, sniffed.error || 'unsupported media type');

    const bytes = Buffer.isBuffer(result.buffer) ? result.buffer : Buffer.from(result.buffer || []);
    res.setHeader('Content-Type', sniffed.mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.status(200).send(bytes);
  };
}

export default createHandler();
