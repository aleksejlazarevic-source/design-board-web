# Status

Production deployment on Vercel Hobby (0 environment variables).

## Live

- **URL:** https://design-board-web.vercel.app
- **Repository:** https://github.com/aleksejlazarevic-source/design-board-web

## Verified

- **Live Outcome Gate:** `node scripts/live-check.mjs https://design-board-web.vercel.app` — 6/6 checks passed.
- **Local suite:** `npm ci && npm run build && npm test` — 85/85 passing.

## Shipped

- Browser-local IndexedDB storage (`design-board-web-v1`).
- SSRF-hardened, IP-pinned `/api/enrich` and `/api/image`.
- Daily GitHub Actions Discover feed (`public/discover-feed.json`, 60 curated sites).
- `<canvas>` screenshot snipping and client-side flat, lazy WASM (`isnet_quint8`) background removal.
- Deterministic plus optional BYOK Gemini style skill `.zip` generator.
- `.zip` board export.
- Non-blocking first-visit contextual tip pop-ups (`public/tips.js`; editable copy at the top of that file).

## Next

- Review or edit tip pop-up copy in `public/tips.js` if desired.