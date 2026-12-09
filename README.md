# Design Board Web

Design Board Web is the free public version of Design Board. Paste sites you like, browse a shared Discover feed, snip details from screenshots, remove backgrounds, and turn a selection into a reusable style skill.

Every visitor's board, screenshots, snips, and skills stay in that browser. There are no accounts. Hosting fits the free Vercel Hobby tier.

## Features

- Paste a public URL. The site is saved immediately, then a screenshot, palette, and declared fonts are filled in behind it.
- Discover shows a curated Screenshot feed, refreshed daily by GitHub Actions. Saving a card keeps it on your board.
- Snip a region of a screenshot on a `<canvas>`, name it, and keep it with the board.
- Remove a flat background in the browser. Photo cutout is a lazy WASM bundle that loads on first use, and falls back to the flat cutout if the model cannot be downloaded.
- Build a style skill from saved sites: a free deterministic draft, or an optional bring-your-own Gemini key. Download the skill as a `.zip` (`SKILL.md`, `sources.md`, and assets).
- Export the whole board as `design-board-YYYY-MM-DD.zip` (Markdown, JSON, and stored images).
- Light and dark themes.

## Local development

Node.js 22 or newer.

```bash
npm install
npm run build
npm run dev
```

`npm run dev` serves the site and the same-origin helpers on a local port. `npm run build` writes the photo background-removal bundle into `public/vendor/` (generated, not committed).

```bash
npm test
```

## Deploying on Vercel Hobby

No environment variables are required.

- Build command: `npm run build`
- Output directory: `public`

Import the repository in Vercel and deploy. The static site and the `/api/enrich`, `/api/image`, and `/api/discover` functions ship together.

After deploy, check the live site with:

```bash
node scripts/live-check.mjs https://<project>.vercel.app
```

An optional `--test-url` (default `https://github.com`) is the public page used for the paste-and-enrich check.

## Privacy and security

Saved sites, screenshots, snips, skills, and image bytes live in IndexedDB (`design-board-web-v1`) on the visitor's device. Nothing is written to an account or a shared database.

`/api/enrich` and `/api/image` only fetch public `http:` and `https:` URLs. They pin DNS answers, reject private and loopback addresses, and re-check every redirect. `/api/image` also requires a same-origin signal, so it is not an open image proxy.

An optional Gemini API key stays in `sessionStorage` unless the visitor asks to remember it on the device. The key is sent only from the browser to Google. It is not sent to the app server and it is not included in a board export.
