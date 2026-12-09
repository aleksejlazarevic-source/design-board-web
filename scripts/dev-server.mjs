import { createReadStream } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
};

const API = {
  '/api/enrich': 'enrich',
  '/api/image': 'image',
  '/api/discover': 'discover',
};

const defaultPublicDir = fileURLToPath(new URL('../public', import.meta.url));

function collapsesToParent(urlPath) {
  let decoded = String(urlPath || '');
  if (decoded.includes('\0')) return true;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return true;
    }
  }
  return decoded.split(/[\\/]/).some((part) => part === '..');
}

function safePublicFile(publicDir, urlPath) {
  if (collapsesToParent(urlPath)) return null;
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/^[/\\]+/, '');
  const root = path.resolve(publicDir);
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

async function isInside(root, file) {
  const realRoot = await realpath(root);
  const realFile = await realpath(file);
  return realFile === realRoot || realFile.startsWith(realRoot + path.sep);
}

function send(nodeRes, status, body, type) {
  nodeRes.statusCode = status;
  if (type) nodeRes.setHeader('Content-Type', type);
  nodeRes.end(body);
}

async function readBody(nodeReq) {
  const chunks = [];
  for await (const chunk of nodeReq) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function wrapResponse(nodeRes) {
  const state = { code: 200 };
  const res = {
    get statusCode() { return state.code; },
    set statusCode(code) { state.code = code; },
    status(code) {
      state.code = code;
      return res;
    },
    setHeader(name, value) {
      nodeRes.setHeader(name, value);
      return res;
    },
    json(data) {
      nodeRes.statusCode = state.code;
      if (!nodeRes.getHeader('Content-Type')) nodeRes.setHeader('Content-Type', 'application/json; charset=utf-8');
      nodeRes.end(JSON.stringify(data));
    },
    send(bufOrStr) {
      nodeRes.statusCode = state.code;
      nodeRes.end(bufOrStr);
    },
  };
  return res;
}

function queryFrom(url) {
  const query = {};
  for (const [key, value] of url.searchParams) {
    if (query[key] === undefined) query[key] = value;
    else if (Array.isArray(query[key])) query[key].push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

function missingModule(err) {
  if (!err) return false;
  if (err.code === 'ERR_MODULE_NOT_FOUND') return true;
  if (String(err.message || '').includes('Cannot find module')) return true;
  return missingModule(err.cause);
}

async function loadHandler(pathname, apiOverrides) {
  if (Object.prototype.hasOwnProperty.call(apiOverrides, pathname)) return apiOverrides[pathname];
  const name = API[pathname];
  if (!name) return null;
  try {
    const mod = await import(new URL(`../api/${name}.js`, import.meta.url).href);
    return mod.default || null;
  } catch (err) {
    if (missingModule(err)) return null;
    throw err;
  }
}

async function serveStatic(nodeReq, nodeRes, publicDir, urlPath) {
  if (nodeReq.method !== 'GET' && nodeReq.method !== 'HEAD') {
    send(nodeRes, 405, 'method not allowed', 'text/plain; charset=utf-8');
    return;
  }
  const file = safePublicFile(publicDir, urlPath);
  if (!file) {
    send(nodeRes, 403, 'forbidden', 'text/plain; charset=utf-8');
    return;
  }
  let info;
  try { info = await stat(file); } catch {
    send(nodeRes, 404, 'not found', 'text/plain; charset=utf-8');
    return;
  }
  if (!info.isFile()) {
    send(nodeRes, 404, 'not found', 'text/plain; charset=utf-8');
    return;
  }
  try {
    if (!(await isInside(publicDir, file))) {
      send(nodeRes, 403, 'forbidden', 'text/plain; charset=utf-8');
      return;
    }
  } catch {
    send(nodeRes, 404, 'not found', 'text/plain; charset=utf-8');
    return;
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  nodeRes.statusCode = 200;
  nodeRes.setHeader('Content-Type', type);
  nodeRes.setHeader('Content-Length', info.size);
  if (nodeReq.method === 'HEAD') {
    nodeRes.end();
    return;
  }
  createReadStream(file).pipe(nodeRes);
}

async function handle(nodeReq, nodeRes, { publicDir, apiOverrides }) {
  const rawPath = String(nodeReq.url || '/').split('?')[0];
  if (collapsesToParent(rawPath)) {
    send(nodeRes, 403, 'forbidden', 'text/plain; charset=utf-8');
    return;
  }
  const url = new URL(nodeReq.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  if (Object.prototype.hasOwnProperty.call(API, pathname)) {
    const handler = await loadHandler(pathname, apiOverrides);
    if (typeof handler !== 'function') {
      send(nodeRes, 404, 'not found', 'text/plain; charset=utf-8');
      return;
    }
    const raw = await readBody(nodeReq);
    const type = String(nodeReq.headers['content-type'] || '');
    let body;
    if (type.includes('application/json')) {
      if (raw.length === 0) body = undefined;
      else {
        try { body = JSON.parse(raw.toString('utf8')); } catch {
          send(nodeRes, 400, 'invalid json', 'text/plain; charset=utf-8');
          return;
        }
      }
    } else body = raw.length ? raw : undefined;
    const req = {
      method: nodeReq.method,
      url: nodeReq.url,
      headers: nodeReq.headers,
      query: queryFrom(url),
      body,
    };
    await handler(req, wrapResponse(nodeRes));
    return;
  }
  const staticPath = pathname === '/' ? '/index.html' : pathname;
  await serveStatic(nodeReq, nodeRes, publicDir, staticPath);
}

export async function createDevServer({ port = 0, host = '127.0.0.1', publicDir = defaultPublicDir, apiOverrides = {} } = {}) {
  const server = http.createServer((req, res) => {
    handle(req, res, { publicDir, apiOverrides }).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(res, 500, err?.message || 'error', 'text/plain; charset=utf-8');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const bound = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    url: `http://${host}:${bound}`,
    port: bound,
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const port = Number(process.env.PORT || 0);
  const srv = await createDevServer({ port });
  console.log(srv.url);
}
