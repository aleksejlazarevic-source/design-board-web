import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'domain',
  'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'perf_hooks',
  'process', 'punycode', 'querystring', 'readline', 'stream', 'string_decoder', 'timers',
  'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

const BANNED = [
  '/api/open',
  '/api/show-folder',
  '/show-folder',
  '/skills/jobs',
  '#nobg-gpu',
  '#modeseg',
  'Ctrl+arrow',
  'openLive',
  'closeLive',
  '/install',
];

function assertNoNodeBuiltins(src, file) {
  const importRe = /(?:import\s+[^'";]*?\s+from\s*|import\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const match of src.matchAll(importRe)) {
    const spec = match[1];
    assert.equal(spec.startsWith('node:'), false, `${file} imports ${spec}`);
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    assert.equal(NODE_BUILTINS.has(bare.split('/')[0]), false, `${file} imports Node built-in ${spec}`);
  }
  assert.doesNotMatch(src, /\brequire\s*\(/, `${file} uses require`);
  assert.doesNotMatch(src, /\bprocess\./, `${file} uses process`);
  assert.doesNotMatch(src, /\bBuffer\b/, `${file} uses Buffer`);
  assert.doesNotMatch(src, /\b__dirname\b|\b__filename\b/, `${file} uses __dirname/__filename`);
}

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  const brace = src.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`unclosed function ${name}`);
}

describe('ui markup', () => {
  test('app.js and skills.js parse as browser ESM with no Node built-ins', () => {
    execFileSync(process.execPath, ['--check', 'public/app.js'], { cwd: root, stdio: 'pipe' });
    execFileSync(process.execPath, ['--check', 'public/skills.js'], { cwd: root, stdio: 'pipe' });
    const app = read('../public/app.js');
    const skills = read('../public/skills.js');
    assertNoNodeBuiltins(app, 'public/app.js');
    assertNoNodeBuiltins(skills, 'public/skills.js');
  });

  test('web UI drops desktop-only routes, live mode, and the GPU toggle', () => {
    const html = read('../public/index.html');
    const app = read('../public/app.js');
    const skills = read('../public/skills.js');
    for (const [name, src] of [['index.html', html], ['app.js', app], ['skills.js', skills]]) {
      for (const banned of BANNED) {
        assert.equal(src.includes(banned), false, `${name} still mentions ${banned}`);
      }
      assert.doesNotMatch(src, /['"]\/open['"]/, `${name} posts /open`);
      assert.doesNotMatch(src, /\/open['"]\s*,\s*['"]POST['"]/, `${name} posts /open`);
    }
    assert.match(app, /mode:\s*'shot'/);
    assert.match(app, /S\.mode\s*=\s*'shot'/);
    assert.doesNotMatch(app, /mode:\s*'live'/);
    assert.match(app, /window\.open\(\s*url\s*,\s*'_blank'\s*,\s*'noopener,noreferrer'\s*\)/);
    assert.match(app, /openShotOverlay/);
    assert.match(app, /closeShotOverlay/);
    assert.match(app, /View &amp; snip/);
  });

  test('#skill-bar stays inside #view-saved and the page copy matches the web app', () => {
    const html = read('../public/index.html');
    const saved = html.slice(html.indexOf('<main id="view-saved"'), html.indexOf('</main>') + '</main>'.length);
    assert.match(saved, /id="view-saved"/);
    assert.match(saved, /id="skill-bar"/);
    assert.doesNotMatch(html.slice(html.indexOf('id="view-discover"')), /id="skill-bar"/);
    assert.match(html, /title="Download everything as a \.zip \(Markdown, JSON & images\)"/);
    assert.match(html, /class="privacy-hint"/);
    assert.match(html, /Saved privately in your browser — no account needed\./);
    assert.match(html, /View &amp; snip/);
    assert.match(html, /<kbd>←<\/kbd> skip/);
    assert.match(html, /<kbd>S<\/kbd> snip/);
    assert.doesNotMatch(html, /inside a site/);
    assert.doesNotMatch(html, /id="nobg-gpu"|class="gpu-toggle"/);
  });

  test('screenshot overlay and privacy hint are styled', () => {
    const css = read('../public/app.css');
    assert.match(css, /\.live-body \.shotfull\s*\{[^}]*position:\s*absolute/);
    assert.match(css, /\.live-body \.shotfull\s*\{[^}]*inset:\s*0/);
    assert.match(css, /\.live-body \.shotfull\s*\{[^}]*overflow:\s*auto/);
    assert.match(css, /\.shot-overlay-img\s*\{[^}]*width:\s*100%/);
    assert.match(css, /\.shot-overlay-img\s*\{[^}]*height:\s*auto/);
    assert.match(css, /\.shot-overlay-img\s*\{[^}]*display:\s*block/);
    assert.match(css, /\.shot-overlay-empty/);
    assert.match(css, /\.privacy-hint/);
  });

  test('skills generate directly, with BYOK controls and browser delivery', () => {
    const skills = read('../public/skills.js');
    assert.match(skills, /id = 'gemini-key-input'/);
    assert.match(skills, /id = 'gemini-key-persist'/);
    assert.match(skills, /id = 'btn-gemini-clear'/);
    assert.match(skills, /AI polish \(optional BYOK Gemini key\)/);
    assert.match(skills, /Remember on this device/);
    assert.match(skills, /Key stays in your browser only — sent directly to Google Gemini, never to our server/);
    assert.match(skills, /mode:\s*'deterministic'/);
    assert.match(skills, /'gemini'/);
    assert.match(skills, /activeAbort/);
    assert.match(skills, /signal:\s*activeAbort\.signal/);
    assert.match(skills, /api\(\s*'\/skills\/generate'\s*,\s*'POST'\s*,\s*body\s*,\s*\{\s*signal:\s*activeAbort\.signal\s*,\s*onStage\s*\}\s*\)/);
    assert.match(skills, /Use free deterministic draft/);
    assert.match(skills, /canFallbackDeterministic/);
    assert.match(skills, /Download \.zip/);
    assert.match(skills, /Copy SKILL\.md/);
    assert.match(skills, /Copy starter prompt/);
    assert.match(skills, /downloadSkillZip\(\s*slug\s*\)/);
    assert.match(skills, /buildStarterPrompt\(\s*slug\s*\)/);
    assert.match(skills, /checkActiveJob:\s*async\s*\(\)\s*=>\s*null/);
    assert.match(skills, /Unzip into ~\/\.agents\/skills\//);
    assert.match(skills, /View SKILL\.md/);
    assert.match(skills, /Hide SKILL\.md/);
    assert.match(skills, /Really delete\?/);
    assert.doesNotMatch(skills, /startPoll|stopPoll|\/skills\/jobs/);
  });

  test('Discover polling does not spin just because the deck is short', () => {
    const app = read('../public/app.js');
    const fn = extractFunction(app, 'schedulePollDiscover');
    assert.match(fn, /S\.tab === 'discover'/);
    assert.match(fn, /S\.counts\.finder && S\.counts\.finder\.running/);
    assert.match(fn, /S\.counts\.working/);
    assert.match(fn, /S\.deck\.slice\(0,\s*3\)\.some/);
    assert.match(fn, /i\.enrich === 'pending'/);
    assert.match(fn, /i\.enrich === 'running'/);
    assert.doesNotMatch(fn, /deck\.length\s*<\s*3/);
    assert.doesNotMatch(app, /deck\.length\s*<\s*3/);
    const find = app.slice(app.indexOf("$('#btn-find').onclick"), app.indexOf('function handleKey'));
    assert.match(find, /S\.counts\.finder = \{ \.\.\.\(S\.counts\.finder \|\| \{\}\), running: true \}/);
    assert.match(find, /updateSub\(\)/);
    assert.match(find, /btn\.disabled = true/);
    assert.match(find, /await api\('\/finder\/run', 'POST'\)/);
    assert.match(find, /S\.counts = r\.counts/);
    assert.match(find, /await loadDeck\(true\)/);
    assert.match(find, /btn\.disabled = false/);
    assert.match(find, /Added \$\{r\.added\} new sites/);
    assert.match(find, /Queue is already up to date/);
  });
});
