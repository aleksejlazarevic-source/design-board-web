import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import zlib from 'node:zlib';

const TRACK = /^(utm_.*|fbclid|gclid|ref|ref_src|via|mc_cid|mc_eid|source|_hsenc|_hsmi)$/i;

const block = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) block.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['100::', 64],
  ['2001:db8::', 32],
]) block.addSubnet(net, prefix, 'ipv6');

function coded(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Trim, drop surrounding brackets, and drop an IPv6 zone id (`%eth0`). */
export function stripIpLiteral(ip) {
  let s = String(ip ?? '').trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1).trim();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  return s;
}

export function isPrivateIp(ip) {
  if (ip == null) return false;
  const s = stripIpLiteral(ip);
  const fam = isIP(s);
  if (fam === 4) return block.check(s, 'ipv4');
  if (fam === 6) return block.check(s, 'ipv6');
  return false;
}

function isLocalhostName(hostname) {
  const bare = String(hostname ?? '').replace(/\.+$/g, '').toLowerCase();
  return bare === 'localhost' || bare.endsWith('.localhost');
}

export function validatePublicUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /\s/.test(s)) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '80' && u.port !== '443') return null;
  if (!u.hostname || isLocalhostName(u.hostname)) return null;
  if (isPrivateIp(u.hostname)) return null;
  return { url: u.toString(), host: u.hostname };
}

export function normalizePublicUrl(raw) {
  const validated = validatePublicUrl(raw);
  if (!validated) return null;
  const u = new URL(validated.url);
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (TRACK.test(key)) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  const host = u.hostname.toLowerCase().replace(/\.+$/g, '').replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '') || '';
  const q = u.searchParams.toString();
  const key = host + path.toLowerCase() + (q ? `?${q}` : '');
  let url = u.toString();
  if (path === '' && url.endsWith('/')) url = url.slice(0, -1);
  return { url, key, host };
}

function normalizeAddresses(result) {
  const rows = Array.isArray(result) ? result : (result && result.address ? [result] : []);
  const out = [];
  for (const item of rows) {
    if (typeof item === 'string') {
      const fam = isIP(item);
      if (fam === 4 || fam === 6) out.push({ address: item, family: fam });
      continue;
    }
    if (!item || !item.address) continue;
    let family = item.family;
    if (family === 'IPv4') family = 4;
    if (family === 'IPv6') family = 6;
    if (family !== 4 && family !== 6) family = isIP(item.address) === 6 ? 6 : 4;
    out.push({ address: item.address, family });
  }
  return out;
}

function callLookup(lookupImpl, hostname) {
  const opts = { all: true, verbatim: true };
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    let ret;
    try {
      ret = lookupImpl(hostname, opts, (err, addresses) => finish(err, addresses));
    } catch (err) {
      finish(err);
      return;
    }
    if (ret && typeof ret.then === 'function') {
      ret.then((value) => finish(null, value), (err) => finish(err));
    }
  });
}

export async function assertPublicHost(hostname, { lookupImpl = dns.lookup } = {}) {
  const host = stripIpLiteral(hostname);
  if (!host) throw coded('empty host', 'ESSRF');
  const resolved = normalizeAddresses(await callLookup(lookupImpl, host));
  if (resolved.length === 0 || resolved.some((item) => isPrivateIp(item.address))) {
    throw coded('resolved address is not public', 'ESSRF');
  }
  return resolved;
}

function mergeHeaders(headers) {
  const out = {
    'accept-encoding': 'identity',
    'user-agent': 'design-board-web',
  };
  for (const [key, value] of Object.entries(headers || {})) out[key.toLowerCase()] = value;
  return out;
}

function pinnedLookup(addresses) {
  const list = addresses.map((item) => ({
    address: item.address,
    family: item.family === 6 ? 6 : 4,
  }));
  return function lookup(host, opts, cb) {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (typeof cb !== 'function') return;
    if (opts && opts.all) cb(null, list.map((item) => ({ address: item.address, family: item.family })));
    else cb(null, list[0].address, list[0].family);
  };
}

function decoderFor(encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
  if (enc === 'deflate') return zlib.createInflate();
  if (enc === 'br') return zlib.createBrotliDecompress();
  return null;
}

function isBenignStreamError(err) {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  return code === 'Z_BUF_ERROR' || code === 'Z_DATA_ERROR' || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ERR_STREAM_DESTROYED'
    || /premature close|unexpected end|Z_BUF_ERROR|Z_DATA_ERROR/i.test(msg);
}

function readLimited(res, req, { maxBytes, truncateOnMaxBytes, encoding, gate }) {
  return new Promise((resolve, reject) => {
    const state = { settled: false, stopping: false };
    const chunks = [];
    let outLen = 0;
    let wireLen = 0;
    const decoder = decoderFor(encoding);

    const destroyQuiet = () => {
      for (const stream of [decoder, res, req]) {
        if (!stream) continue;
        stream.removeAllListeners('error');
        stream.on('error', () => {});
      }
      try { if (decoder) res.unpipe(decoder); } catch { /* not piped */ }
      try { decoder?.destroy(); } catch { /* already closed */ }
      try { res.destroy(); } catch { /* already closed */ }
      try { req.destroy(); } catch { /* already closed */ }
    };
    const finish = (value) => {
      if (state.settled) return;
      state.settled = true;
      gate.bodyDone = true;
      destroyQuiet();
      resolve(value);
    };
    const fail = (err) => {
      if (state.settled) return;
      state.settled = true;
      gate.bodyDone = true;
      destroyQuiet();
      reject(err);
    };
    const overLimit = () => {
      if (truncateOnMaxBytes) finish({ buffer: Buffer.concat(chunks), truncated: true });
      else fail(coded('response exceeded maxBytes', 'EMAXBYTES'));
    };
    const take = (chunk) => {
      if (state.settled) return;
      const room = maxBytes - outLen;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        outLen = maxBytes;
        state.stopping = true;
        overLimit();
        return;
      }
      chunks.push(chunk);
      outLen += chunk.length;
    };

    if (!decoder) {
      res.on('error', (err) => { if (!state.settled) fail(err); });
      req.on('error', (err) => { if (!state.settled) fail(err); });
      res.on('data', take);
      res.on('end', () => finish({ buffer: Buffer.concat(chunks), truncated: false }));
      return;
    }

    const onDecoderError = (err) => {
      if (state.settled) return;
      if (state.stopping && isBenignStreamError(err)) {
        overLimit();
        return;
      }
      fail(err);
    };
    decoder.on('data', take);
    decoder.on('end', () => {
      if (state.settled) return;
      if (state.stopping) {
        overLimit();
        return;
      }
      finish({ buffer: Buffer.concat(chunks), truncated: false });
    });
    decoder.on('error', onDecoderError);
    res.on('error', (err) => {
      if (state.settled || (state.stopping && isBenignStreamError(err))) return;
      fail(err);
    });
    req.on('error', (err) => {
      if (state.settled || gate.bodyDone || (state.stopping && isBenignStreamError(err))) return;
      fail(err);
    });

    res.on('data', (chunk) => {
      if (state.settled || state.stopping) return;
      let piece = chunk;
      const room = maxBytes - wireLen;
      if (piece.length > room) {
        if (!truncateOnMaxBytes) {
          fail(coded('response exceeded maxBytes', 'EMAXBYTES'));
          return;
        }
        piece = room > 0 ? piece.subarray(0, room) : Buffer.alloc(0);
        state.stopping = true;
      }
      wireLen += piece.length;
      if (piece.length && !state.settled) decoder.write(piece);
      if (state.stopping && !state.settled) decoder.end();
    });
    res.on('end', () => {
      if (state.settled || state.stopping) return;
      decoder.end();
    });
  });
}

function requestOnce(parsed, addresses, opts) {
  const lib = opts.requestImpl || (parsed.protocol === 'https:' ? https.request : http.request);
  const bare = stripIpLiteral(parsed.hostname);
  const reqOpts = {
    protocol: parsed.protocol,
    hostname: bare,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    method: 'GET',
    path: `${parsed.pathname}${parsed.search}`,
    headers: mergeHeaders(opts.headers),
    agent: false,
    autoSelectFamily: true,
    lookup: pinnedLookup(addresses),
  };
  if (parsed.protocol === 'https:') reqOpts.servername = bare;

  return new Promise((resolve, reject) => {
    const gate = { bodyDone: false };
    let settled = false;
    let timedOut = false;
    let req;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => {
      const err = coded(timedOut ? 'timeout' : 'aborted', timedOut ? 'ETIMEOUT' : 'EABORTED');
      try { req?.destroy(); } catch { /* already destroyed */ }
      finish(err);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, opts.timeoutMs);
    if (opts.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer);
        finish(coded('aborted', 'EABORTED'));
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      req = lib(reqOpts, (res) => {
        const status = res.statusCode || 0;
        if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
          gate.bodyDone = true;
          res.on('error', () => {});
          try { res.destroy(); } catch { /* ignore */ }
          finish(null, { redirect: true, status, location: res.headers.location || '' });
          return;
        }
        const encoding = res.headers['content-encoding'] || '';
        const contentType = String(res.headers['content-type'] || '');
        readLimited(res, req, {
          maxBytes: opts.maxBytes,
          truncateOnMaxBytes: opts.truncateOnMaxBytes,
          encoding,
          gate,
        }).then(
          (body) => finish(null, { redirect: false, status, contentType, ...body }),
          (err) => finish(err),
        );
      });
    } catch (err) {
      finish(err);
      return;
    }
    req.on('error', (err) => {
      if (settled || gate.bodyDone) return;
      if (timedOut) return finish(coded('timeout', 'ETIMEOUT'));
      if (opts.signal?.aborted) return finish(coded('aborted', 'EABORTED'));
      finish(err);
    });
    req.end();
  });
}

export async function safeFetch(url, options = {}) {
  const {
    timeoutMs = 7500,
    maxBytes = 1_500_000,
    truncateOnMaxBytes = false,
    maxRedirects = 5,
    headers = {},
    signal,
    requestImpl,
    lookupImpl,
    validateImpl = validatePublicUrl,
    assertPublicHostImpl = assertPublicHost,
  } = options;

  let current = url;
  for (let redirects = 0; ; redirects++) {
    if (signal?.aborted) throw coded('aborted', 'EABORTED');
    const validated = validateImpl(current);
    if (!validated?.url) throw coded('URL blocked', 'ESSRF');
    let parsed;
    try { parsed = new URL(validated.url); } catch { throw coded('URL blocked', 'ESSRF'); }
    const addresses = await assertPublicHostImpl(parsed.hostname, { lookupImpl });
    if (!Array.isArray(addresses) || addresses.length === 0) throw coded('no public addresses', 'ESSRF');
    const hop = await requestOnce(parsed, addresses, {
      timeoutMs, maxBytes, truncateOnMaxBytes, headers, signal, requestImpl,
    });
    if (!hop.redirect) {
      return {
        ok: hop.status >= 200 && hop.status < 300,
        status: hop.status,
        url: validated.url,
        contentType: hop.contentType,
        buffer: hop.buffer,
        truncated: !!hop.truncated,
      };
    }
    if (redirects >= maxRedirects) throw coded('too many redirects', 'EREDIRECT');
    if (!hop.location) throw coded('redirect missing location', 'EREDIRECT');
    current = new URL(hop.location, validated.url).href;
  }
}

function headerValue(headers, name) {
  const value = headers?.[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

export function checkSameOrigin(req, { requireHeader = false } = {}) {
  const headers = req?.headers || {};
  const raw = headerValue(headers, 'x-forwarded-host') || headerValue(headers, 'host') || '';
  const expectedHost = String(raw).split(',')[0].trim().toLowerCase();
  if (!expectedHost) return { ok: false, reason: 'missing-host' };

  const secFetch = headerValue(headers, 'sec-fetch-site');
  if (secFetch !== undefined && String(secFetch).toLowerCase() !== 'same-origin') {
    return { ok: false, reason: 'cross-site' };
  }

  const origin = headerValue(headers, 'origin');
  if (origin !== undefined) {
    try {
      const u = new URL(origin);
      if (u.host.toLowerCase() !== expectedHost) return { ok: false, reason: 'invalid-origin' };
    } catch {
      return { ok: false, reason: 'invalid-origin' };
    }
  }

  const referer = headerValue(headers, 'referer');
  if (referer !== undefined) {
    try {
      const u = new URL(referer);
      if (u.host.toLowerCase() !== expectedHost) return { ok: false, reason: 'invalid-referer' };
    } catch {
      return { ok: false, reason: 'invalid-referer' };
    }
  }

  if (requireHeader) {
    if (headerValue(headers, 'x-board') !== '1') return { ok: false, reason: 'missing-board' };
    return { ok: true };
  }

  const signaled = headerValue(headers, 'x-board') === '1'
    || (secFetch !== undefined && String(secFetch).toLowerCase() === 'same-origin')
    || origin !== undefined
    || referer !== undefined;
  if (!signaled) return { ok: false, reason: 'missing-signal' };
  return { ok: true };
}
