# Status

Wave 1 bootstrap (W1.1) is on branch `feat/w1-1`.

## Landed here

- Package scaffold, Vercel config, and gitignore. Generated `public/vendor/` stays untracked; `package-lock.json` is committed.
- Local dev server, SSRF-safe fetch, and HTML metadata helpers.
- Client photo background-removal bundle pipeline, with an offline headless Chromium import test.

## Not in this wave

- Serverless `api/` routes, the Discover feed, the IndexedDB store, and the adapted UI.

## Check

`npm ci && npm run build && node --test test/ssrf-meta.test.mjs test/photo-nobg-bundle.test.mjs`
