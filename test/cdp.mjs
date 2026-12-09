import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function browserBin() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function asText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString();
  return String(data ?? '');
}

function argText(arg) {
  if (!arg) return '';
  if (arg.value !== undefined) return String(arg.value);
  return arg.description || arg.unserializableValue || '';
}

async function killGroup(child) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* already gone */ } }
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  if (child.exitCode == null && child.signalCode == null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  }
}

function waitForFilePort(profile, child, timeoutMs) {
  const file = join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (child.exitCode != null) return reject(new Error('chromium exited before DevTools port was ready'));
      if (existsSync(file)) {
        const [portLine] = readFileSync(file, 'utf8').trim().split('\n');
        if (/^\d+$/.test(portLine || '')) return resolve(Number(portLine));
      }
      if (Date.now() > deadline) return reject(new Error('DevToolsActivePort missing'));
      setTimeout(tick, 40);
    };
    tick();
  });
}

async function pageTarget(port) {
  const deadline = Date.now() + 8000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch (err) { last = err.message; }
    try {
      const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      if (created.ok) {
        const page = await created.json();
        if (page.webSocketDebuggerUrl) return page;
      }
    } catch (err) { last = err.message; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no DevTools page target${last ? `: ${last}` : ''}`);
}

function openSocket(url) {
  const ws = new WebSocket(url);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools websocket timeout')), 8000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('DevTools websocket error')); }, { once: true });
  });
}

class Cdp {
  constructor(ws, child, profile) {
    this.ws = ws;
    this.child = child;
    this.profile = profile;
    this.nextId = 0;
    this.pending = new Map();
    this.errors = [];
    this.networkLog = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(asText(ev.data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const waiter = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || 'cdp error'));
        else waiter.resolve(msg.result || {});
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.errors.push((msg.params.args || []).map(argText).join(' ') || 'console.error');
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails || {};
        this.errors.push(details.exception?.description || details.text || 'exception');
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        const entry = msg.params.entry;
        const text = entry.text || 'log error';
        if (entry.source === 'network') this.networkLog.push(text);
        else this.errors.push(text);
      }
    });
    ws.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('cdp closed'));
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ws.removeEventListener('message', onMsg);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      const onMsg = (ev) => {
        let msg;
        try { msg = JSON.parse(asText(ev.data)); } catch { return; }
        if (msg.method !== method) return;
        clearTimeout(timer);
        this.ws.removeEventListener('message', onMsg);
        resolve(msg.params || {});
      };
      this.ws.addEventListener('message', onMsg);
    });
  }

  async openPage(url) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Log.enable');
    const loaded = this.waitEvent('Page.loadEventFired', 20000);
    const nav = await this.send('Page.navigate', { url });
    if (nav.errorText) throw new Error(nav.errorText);
    await loaded;
  }

  async evalJs(expr) {
    const result = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(details.exception?.description || details.text || 'eval failed');
    }
    return result.result?.value;
  }

  async waitFor(expr, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        if (await this.evalJs(`Boolean(${expr})`)) return;
      } catch (err) { last = err; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`waitFor timeout: ${expr}${last ? ` (${last.message})` : ''}`);
  }

  consoleErrors() { return [...this.errors]; }

  networkErrors() { return [...this.networkLog]; }

  async close() {
    try { this.ws.close(); } catch { /* socket already closed */ }
    await killGroup(this.child);
    for (let i = 0; i < 5; i++) {
      try { rmSync(this.profile, { recursive: true, force: true }); return; } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    rmSync(this.profile, { recursive: true, force: true });
  }
}

export async function launchCdp({ offline = true } = {}) {
  const bin = browserBin();
  if (!bin) throw new Error('chromium not found');
  const profile = mkdtempSync(join(tmpdir(), 'db-cdp-'));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
  ];
  // Offline tests must not resolve public hosts. The live gate opts out.
  if (offline) args.push('--host-resolver-rules=MAP * 0.0.0.0, EXCLUDE 127.0.0.1');
  args.push('about:blank');
  const child = spawn(bin, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-2000); });
  child.unref();
  try {
    const port = await waitForFilePort(profile, child, 10000);
    const page = await pageTarget(port);
    const ws = await openSocket(page.webSocketDebuggerUrl);
    return new Cdp(ws, child, profile);
  } catch (error) {
    await killGroup(child);
    rmSync(profile, { recursive: true, force: true });
    error.message += err ? `\n${err}` : '';
    throw error;
  }
}
