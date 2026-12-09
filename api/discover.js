import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fetchLiveDiscoverFast } from '../lib/discover-sources.mjs';
import { safeFetch } from '../lib/ssrf.mjs';

function readFeed(feedPath) {
  try {
    const data = JSON.parse(readFileSync(feedPath, 'utf8'));
    return {
      items: Array.isArray(data?.items) ? data.items : [],
      updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : '',
    };
  } catch {
    return { items: [], updatedAt: '' };
  }
}

function wantsRefresh(req) {
  if (req?.query?.refresh === '1') return true;
  return /(?:\?|&)refresh=1(?:&|#|$)/.test(String(req?.url || ''));
}

function raceSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('timeout'), { name: 'TimeoutError', code: 'ETIMEOUT' }));
    const onAbort = () => fail();
    if (signal.aborted) {
      promise.then(() => {}, () => {});
      fail();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function createHandler({
  feedPath = fileURLToPath(new URL('../public/discover-feed.json', import.meta.url)),
  safeFetchImpl = safeFetch,
  liveRefreshImpl = fetchLiveDiscoverFast,
  refreshBudgetMs = 5000,
} = {}) {
  return async function handler(req, res) {
    if (req?.method !== 'GET') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }
    const feed = readFeed(feedPath);
    let items = feed.items;
    let source = 'feed';
    if (wantsRefresh(req)) {
      const signal = AbortSignal.timeout(refreshBudgetMs);
      try {
        const live = await raceSignal(
          Promise.resolve(liveRefreshImpl({ safeFetchImpl, budgetMs: refreshBudgetMs, signal })),
          signal,
        );
        const seen = new Set(items.map((item) => item?.urlKey).filter(Boolean));
        const fresh = [];
        for (const item of live || []) {
          if (!item?.urlKey || seen.has(item.urlKey)) continue;
          seen.add(item.urlKey);
          fresh.push(item);
        }
        if (fresh.length) items = [...fresh, ...items];
        source = 'live+feed';
      } catch {
        items = feed.items;
        source = 'feed';
      }
    }
    res.setHeader('Cache-Control', 'public, s-maxage=300, max-age=60');
    res.status(200).json({ items, updatedAt: feed.updatedAt, source });
  };
}

export default createHandler();
