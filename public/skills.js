// Saved-tab skill selection, preview modal, and saved-skills drawer.
// Generation runs in the browser via POST /skills/generate (no job polling).
// The selection bar is mounted once: later updates only touch text, hidden, and disabled
// so the style-name input keeps focus across renderBoard() polls.
import {
  MAX_SITES,
  pruneSelection,
  summarizeSelection,
  selectionWarning,
  buildStarterPrompt,
  escapeHtml,
  formatCoverageNote,
  formatActiveJob,
} from './skills-logic.js';

let instance = null;

const LOCAL_SKILL_HINT = 'Unzip into ~/.agents/skills/, ~/.cursor/skills/, ~/.claude/skills/, or ~/.gemini/skills/ to use with your coding agent.';
const KEY_NOTE = 'Key stays in your browser only — sent directly to Google Gemini, never to our server';

function el(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function button(label, className) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = label;
  return node;
}

function skillMarkdown(skill) {
  if (!skill || typeof skill !== 'object') return '';
  if (typeof skill.skillMd === 'string') return skill.skillMd;
  if (typeof skill.md === 'string') return skill.md;
  if (typeof skill.content === 'string') return skill.content;
  if (skill.files && typeof skill.files['SKILL.md'] === 'string') return skill.files['SKILL.md'];
  return '';
}

function skillTitle(skill) {
  if (!skill) return 'Untitled skill';
  return skill.displayName || skill.name || skill.title || skill.slug || 'Untitled skill';
}

function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.code === 20 || err.code === 'ABORT_ERR');
}

function mapStage(stage) {
  const raw = typeof stage === 'string'
    ? stage
    : (stage && typeof stage === 'object' ? (stage.stage || stage.name || '') : '');
  if (raw === 'preparing') return 'staging';
  return raw || 'staging';
}

export function initSkills(opts = {}) {
  if (instance) return instance;
  instance = createSkills(opts);
  return instance;
}

function createSkills(opts) {
  const {
    api, esc, toast, S, $, getVisibleItems, onSelectionChange, downloadSkillZip, geminiKeyStore,
  } = opts;
  const safeEsc = typeof esc === 'function' ? esc : escapeHtml;

  let selecting = false;
  let selected = new Set();
  let linkedSnips = [];
  let snipToken = 0;
  let jobBusy = false;
  let cancelRequested = false;
  let lastBody = null;
  let preview = null;
  let listGen = 0;
  let genToken = 0;
  let activeAbort = null;

  const ui = {};
  const bar = q('#skill-bar');
  const modal = q('#skill-modal');
  const drawer = q('#skills-drawer');

  if (bar) mountBar(bar);
  if (modal) {
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
  }
  bindGlobal();
  const checkActiveJob = async () => null;
  if (typeof api === 'function') checkActiveJob();

  function q(sel) {
    if (typeof $ !== 'function') return null;
    try { return $(sel); } catch { return null; }
  }

  function say(msg) {
    if (typeof toast !== 'function') return;
    const raw = String(msg ?? '');
    if (!raw) return;
    toast(safeEsc(raw));
  }

  function notify() {
    if (typeof onSelectionChange !== 'function') return;
    try { onSelectionChange(); } catch { /* selection still stands if the board render throws */ }
  }

  function savedItems() {
    return (S && Array.isArray(S.items)) ? S.items : [];
  }

  function currentSummary() {
    return summarizeSelection(selected, savedItems(), linkedSnips);
  }

  function sameSet(a, b) {
    if (a.size !== b.size) return false;
    for (const id of a) if (!b.has(id)) return false;
    return true;
  }

  function hasGeminiKey() {
    if (!geminiKeyStore || typeof geminiKeyStore.get !== 'function') return false;
    try {
      const key = geminiKeyStore.get();
      return typeof key === 'string' && key.trim().length > 0;
    } catch {
      return false;
    }
  }

  function mountBar(node) {
    node.classList.add('skill-bar');
    node.setAttribute('role', 'region');
    node.setAttribute('aria-label', 'Create a style skill from the selection');
    node.replaceChildren();

    const count = el('span', 'skill-count');
    count.textContent = '0 selected';
    const btnVisible = button('Select visible', 'btn');
    const btnClear = button('Clear', 'btn');
    const btnCancel = button('Cancel', 'btn ghost');
    const warn = el('span', 'skill-warn');
    warn.hidden = true;
    warn.setAttribute('role', 'status');

    const name = document.createElement('input');
    name.type = 'text';
    name.id = 'skill-name-input';
    name.placeholder = 'Style name (optional, e.g. Warm editorial)';
    name.autocomplete = 'off';
    name.spellcheck = false;

    const snipLabel = el('label', 'skill-snips');
    snipLabel.hidden = true;
    const snipInput = document.createElement('input');
    snipInput.type = 'checkbox';
    snipInput.id = 'skill-include-snips';
    snipInput.checked = true;
    const snipText = document.createElement('span');
    snipText.textContent = 'Include linked snips';
    snipLabel.append(snipInput, snipText);

    const actions = el('div', 'skill-create-actions');
    const createFree = button('Create free draft', 'primary');
    createFree.id = 'btn-create-skill';
    createFree.disabled = true;
    const createGemini = button('Create with Gemini (BYOK)', 'primary');
    createGemini.id = 'btn-create-gemini';
    createGemini.hidden = true;
    actions.append(createFree, createGemini);

    const panel = document.createElement('details');
    panel.className = 'gemini-key-panel';
    panel.id = 'gemini-key-panel';
    const summary = document.createElement('summary');
    summary.textContent = 'AI polish (optional BYOK Gemini key)';
    const keyBody = el('div', 'gemini-key-body');
    const keyInput = document.createElement('input');
    keyInput.type = 'password';
    keyInput.id = 'gemini-key-input';
    keyInput.autocomplete = 'off';
    keyInput.spellcheck = false;
    keyInput.placeholder = 'Gemini API key';
    keyInput.setAttribute('aria-label', 'Gemini API key');
    const persistLabel = el('label', 'gemini-key-persist');
    const persistInput = document.createElement('input');
    persistInput.type = 'checkbox';
    persistInput.id = 'gemini-key-persist';
    const persistText = document.createElement('span');
    persistText.textContent = 'Remember on this device';
    persistLabel.append(persistInput, persistText);
    const saveKey = button('Save key', 'btn');
    saveKey.id = 'btn-gemini-save';
    const clearKey = button('Clear key', 'btn ghost');
    clearKey.id = 'btn-gemini-clear';
    const keyState = el('p', 'gemini-key-state');
    keyState.id = 'gemini-key-state';
    const keyNote = el('p', 'gemini-key-note');
    keyNote.textContent = KEY_NOTE;
    keyBody.append(keyInput, persistLabel, saveKey, clearKey, keyState, keyNote);
    panel.append(summary, keyBody);

    btnVisible.addEventListener('click', selectVisible);
    btnClear.addEventListener('click', clearSelection);
    btnCancel.addEventListener('click', exitSelectMode);
    createFree.addEventListener('click', () => { onCreate('deterministic'); });
    createGemini.addEventListener('click', () => { onCreate('gemini'); });
    saveKey.addEventListener('click', saveGeminiKey);
    clearKey.addEventListener('click', clearGeminiKey);
    keyInput.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); saveGeminiKey(); }
    });

    node.append(count, btnVisible, btnClear, btnCancel, warn, name, snipLabel, actions, panel);
    ui.count = count;
    ui.warn = warn;
    ui.name = name;
    ui.snipLabel = snipLabel;
    ui.snipInput = snipInput;
    ui.snipText = snipText;
    ui.createFree = createFree;
    ui.createGemini = createGemini;
    ui.keyInput = keyInput;
    ui.keyPersist = persistInput;
    ui.keyState = keyState;
    node.hidden = true;
    refreshKeyUi({ syncPersist: true });
  }

  function refreshKeyUi({ syncPersist = false } = {}) {
    const keyed = hasGeminiKey();
    if (ui.createGemini) ui.createGemini.hidden = !keyed;
    if (ui.createFree) ui.createFree.className = keyed ? 'btn' : 'primary';
    if (ui.keyState) {
      let persisted = false;
      try { persisted = !!(keyed && geminiKeyStore && geminiKeyStore.isPersisted()); } catch { persisted = false; }
      ui.keyState.textContent = keyed
        ? (persisted ? 'Key remembered on this device.' : 'Key saved for this session.')
        : 'No key saved. A free draft needs no key.';
      ui.keyState.classList.toggle('has-key', keyed);
    }
    if (ui.keyInput) ui.keyInput.placeholder = keyed ? 'Key saved — paste a new key to replace' : 'Gemini API key';
    if (syncPersist && ui.keyPersist) {
      try { ui.keyPersist.checked = !!(keyed && geminiKeyStore && geminiKeyStore.isPersisted()); }
      catch { ui.keyPersist.checked = false; }
    }
  }

  function saveGeminiKey() {
    const key = ui.keyInput ? ui.keyInput.value.trim() : '';
    if (!key) { say('Paste a Gemini API key to save it'); return; }
    if (!geminiKeyStore || typeof geminiKeyStore.set !== 'function') { say('Key storage isn’t available'); return; }
    const persist = !!(ui.keyPersist && ui.keyPersist.checked);
    geminiKeyStore.set(key, { persist });
    ui.keyInput.value = '';
    refreshKeyUi({ syncPersist: true });
    refreshBar();
    say(persist ? 'Gemini key remembered on this device' : 'Gemini key saved for this session');
  }

  function clearGeminiKey() {
    if (geminiKeyStore && typeof geminiKeyStore.clear === 'function') geminiKeyStore.clear();
    if (ui.keyInput) ui.keyInput.value = '';
    if (ui.keyPersist) ui.keyPersist.checked = false;
    refreshKeyUi({ syncPersist: true });
    refreshBar();
    say('Gemini key cleared');
  }

  function refreshBar() {
    if (!bar || !ui.count) return;
    const summary = currentSummary();
    bar.hidden = !selecting;
    ui.count.textContent = `${summary.count} selected`;
    const warning = selectionWarning(summary);
    ui.warn.hidden = !warning;
    ui.warn.textContent = warning;
    ui.warn.classList.toggle('hard', !!summary.overHardLimit);
    const showSnips = summary.linkedSnipCount > 0;
    ui.snipLabel.hidden = !showSnips;
    ui.snipText.textContent = `Include ${summary.linkedSnipCount} linked snip${summary.linkedSnipCount === 1 ? '' : 's'}`;
    const disabled = !summary.canGenerate || jobBusy;
    if (ui.createFree) ui.createFree.disabled = disabled;
    if (ui.createGemini) ui.createGemini.disabled = disabled;
    refreshKeyUi();
  }

  function visibleItems() {
    if (typeof getVisibleItems !== 'function') return [];
    try {
      const items = getVisibleItems();
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  function selectVisible() {
    let added = false;
    for (const item of visibleItems()) {
      if (!item || item.id == null || selected.has(item.id)) continue;
      selected.add(item.id);
      added = true;
    }
    if (!selecting) {
      selecting = true;
      loadLinkedSnips();
    }
    refreshBar();
    if (added || selecting) notify();
  }

  function clearSelection() {
    if (!selected.size) return;
    selected = new Set();
    refreshBar();
    notify();
  }

  function isSelecting() {
    return selecting;
  }

  function isSelected(id) {
    return selected.has(id);
  }

  function toggleSelect(id) {
    if (id == null) return false;
    if (!selecting) {
      selecting = true;
      loadLinkedSnips();
    }
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    refreshBar();
    notify();
    return selected.has(id);
  }

  function enterSelectMode() {
    const start = !selecting;
    selecting = true;
    refreshBar();
    if (start) loadLinkedSnips();
    notify();
  }

  function exitSelectMode() {
    if (!selecting && selected.size === 0) {
      refreshBar();
      return;
    }
    selecting = false;
    selected = new Set();
    snipToken += 1;
    refreshBar();
    notify();
  }

  function syncItems() {
    const next = pruneSelection(selected, savedItems());
    const changed = !sameSet(selected, next);
    selected = next;
    if (selecting) refreshBar();
    if (changed) notify();
  }

  function snipsFrom(data) {
    if (Array.isArray(data && data.snips)) return data.snips;
    const out = [];
    for (const group of (data && data.groups) || []) {
      for (const snip of group.snips || []) out.push(snip);
    }
    return out;
  }

  async function loadLinkedSnips() {
    const token = ++snipToken;
    if (typeof api !== 'function') return;
    try {
      const data = await api('/snips');
      if (token !== snipToken || !selecting) return;
      linkedSnips = snipsFrom(data);
      refreshBar();
    } catch {
      if (token !== snipToken) return;
      linkedSnips = [];
      refreshBar();
    }
  }

  function bodyFromSelection() {
    const summary = currentSummary();
    const items = savedItems().filter(item => item && selected.has(item.id));
    const seen = new Set();
    const itemIds = [];
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      itemIds.push(item.id);
    }
    const name = ui.name ? ui.name.value.trim() : '';
    const body = {
      itemIds,
      includeSnips: !!(ui.snipInput && ui.snipInput.checked && summary.linkedSnipCount > 0),
      mode: 'deterministic',
    };
    if (name) body.name = name;
    return body;
  }

  function onCreate(mode) {
    if (jobBusy) return;
    const summary = currentSummary();
    if (!summary.canGenerate) return;
    startGenerate(mode === 'gemini' ? 'gemini' : 'deterministic');
  }

  async function startGenerate(mode, base) {
    const src = base && Array.isArray(base.itemIds) ? base : bodyFromSelection();
    const chosen = mode === 'gemini' ? 'gemini' : 'deterministic';
    const body = {
      itemIds: src.itemIds || [],
      includeSnips: !!src.includeSnips,
      mode: chosen,
    };
    if (src.name) body.name = src.name;
    if (!body.itemIds.length) {
      showError({ message: 'Select at least one saved site.' });
      return;
    }
    if (body.itemIds.length > MAX_SITES) {
      showError({ message: `A skill can include at most ${MAX_SITES} sites.` });
      return;
    }
    if (chosen === 'gemini' && !hasGeminiKey()) {
      lastBody = body;
      showError({ message: 'Save a Gemini API key first, or create a free draft.', canFallbackDeterministic: true });
      return;
    }
    lastBody = body;
    if (activeAbort) activeAbort.abort();
    activeAbort = new AbortController();
    const token = ++genToken;
    cancelRequested = false;
    jobBusy = true;
    refreshBar();
    showRunning({ status: 'running', stage: 'staging', itemCount: body.itemIds.length }, { fresh: true });
    const onStage = (stage) => {
      if (token !== genToken || !activeAbort || activeAbort.signal.aborted) return;
      showRunning({ status: 'running', stage: mapStage(stage), itemCount: body.itemIds.length });
    };
    try {
      const response = await api('/skills/generate', 'POST', body, { signal: activeAbort.signal, onStage });
      if (token !== genToken) return;
      if (activeAbort && activeAbort.signal.aborted) {
        showCancelled();
        return;
      }
      showDone(response || {});
    } catch (err) {
      if (token !== genToken) return;
      if (cancelRequested || (activeAbort && activeAbort.signal.aborted) || isAbortError(err)) {
        showCancelled();
        return;
      }
      showError(err);
    }
  }

  function normalizeRunning(job) {
    return {
      status: 'running',
      stage: job && job.stage,
      itemCount: job && job.itemCount,
    };
  }

  function showRunning(job, opts = {}) {
    jobBusy = true;
    if (!modal) return;
    const reveal = opts.reveal !== false;
    if (modal.dataset.view === 'running' && !opts.fresh) {
      const status = modal.querySelector('.skill-status');
      if (status) status.textContent = formatActiveJob(normalizeRunning(job));
      if (reveal) modal.hidden = false;
      return;
    }
    const card = shell('Creating skill');
    modal.dataset.view = 'running';
    modal.setAttribute('aria-busy', 'true');
    const row = el('div', 'skill-status-row');
    row.append(el('span', 'skill-spin'));
    const status = el('p', 'skill-status');
    status.textContent = formatActiveJob(normalizeRunning(job));
    row.append(status);
    const actions = el('div', 'skill-actions');
    const cancel = button('Cancel', 'btn skill-cancel');
    cancel.addEventListener('click', () => { cancelGenerate(); });
    actions.append(cancel);
    card.append(row, actions);
    if (!reveal) modal.hidden = true;
  }

  function describeGenerateError(err) {
    const message = err && (err.message != null || err.error != null)
      ? String(err.message || err.error).trim()
      : '';
    const status = Number(err && err.status);
    const base = message || 'Something went wrong while creating the skill.';
    if (status && !base.includes(String(status))) return `${base} (HTTP ${status})`;
    return base;
  }

  function showError(err) {
    jobBusy = false;
    activeAbort = null;
    cancelRequested = false;
    refreshBar();
    const message = describeGenerateError(err);
    if (!modal) {
      say(message);
      return;
    }
    const card = shell('Couldn’t create the skill');
    modal.dataset.view = 'error';
    modal.setAttribute('aria-busy', 'false');
    const p = el('p', 'skill-error');
    p.textContent = message;
    const actions = el('div', 'skill-actions');
    const failedGemini = !!(lastBody && lastBody.mode === 'gemini');
    const offerFallback = !!(err && err.canFallbackDeterministic) || failedGemini;
    if (offerFallback && (!lastBody || lastBody.mode !== 'deterministic')) {
      const fallback = button('Use free deterministic draft', 'btn skill-fallback');
      fallback.addEventListener('click', () => { startGenerate('deterministic', lastBody); });
      actions.append(fallback);
    }
    const retry = button('Retry', 'btn');
    retry.addEventListener('click', () => {
      startGenerate(lastBody && lastBody.mode === 'gemini' ? 'gemini' : 'deterministic', lastBody);
    });
    const done = button('Done', 'btn ghost');
    done.addEventListener('click', closeModal);
    actions.append(retry, done);
    card.append(p, actions);
  }

  function mergeResult(result) {
    const prev = preview || {};
    const skill = result && result.skill && typeof result.skill === 'object' ? result.skill : {};
    const slug = (result && result.slug) || skill.slug || prev.slug || '';
    const synthesisMode = (result && result.synthesisMode) || skill.synthesisMode || prev.synthesisMode || '';
    return {
      slug,
      displayName: (result && result.displayName) || skill.displayName || skill.name || prev.displayName || slug,
      skillMd: (result && result.skillMd) || skillMarkdown(skill) || skillMarkdown(result) || prev.skillMd || '',
      coverage: (result && result.coverage) || skill.coverage || prev.coverage || null,
      synthesisMode,
      starterPrompt: (result && result.starterPrompt) || skill.starterPrompt || prev.starterPrompt || (slug ? buildStarterPrompt(slug) : ''),
    };
  }

  function synthesisBadge(skill) {
    const mode = String((skill && (skill.synthesisMode || skill.mode)) || '');
    const gemini = /gemini/i.test(mode);
    const badge = el('span', 'skill-badge ' + (gemini ? 'gemini' : 'draft'));
    badge.textContent = gemini ? 'Gemini' : 'Free draft';
    return badge;
  }

  function showDone(result) {
    jobBusy = false;
    activeAbort = null;
    cancelRequested = false;
    refreshBar();
    preview = mergeResult(result);
    if (isSkillsDrawerOpen()) loadSkillList();
    else refreshBadgeQuiet();
    if (!modal) {
      say(preview.slug ? `Skill ready: ${preview.slug}` : 'Skill ready');
      return;
    }
    const card = shell(preview.displayName || preview.slug || 'Skill ready');
    modal.dataset.view = 'done';
    modal.setAttribute('aria-busy', 'false');
    const slugEl = el('p', 'skill-slug');
    slugEl.textContent = preview.slug || '';
    const coverage = el('p', 'skill-coverage');
    coverage.textContent = formatCoverageNote(preview.coverage);
    if (!coverage.textContent) coverage.hidden = true;
    const pre = el('pre', 'skill-md');
    pre.textContent = preview.skillMd || 'No SKILL.md was returned.';
    const actions = el('div', 'skill-actions');
    appendDelivery(actions, preview);
    const del = button('Delete', 'btn danger');
    del.addEventListener('click', () => { deletePreview(del); });
    const done = button('Done', 'btn ghost');
    done.addEventListener('click', closeModal);
    actions.append(del, done);
    const hint = el('p', 'skill-local-hint');
    hint.textContent = LOCAL_SKILL_HINT;
    card.append(synthesisBadge(preview), slugEl, coverage, actions, hint, pre);
  }

  function showCancelled() {
    genToken += 1;
    jobBusy = false;
    activeAbort = null;
    cancelRequested = false;
    refreshBar();
    if (!modal) {
      say('Skill generation was cancelled');
      return;
    }
    const card = shell('Cancelled');
    modal.dataset.view = 'cancelled';
    modal.setAttribute('aria-busy', 'false');
    const p = el('p', 'skill-status');
    p.textContent = 'Skill generation was cancelled.';
    const actions = el('div', 'skill-actions');
    const done = button('Done', 'btn');
    done.addEventListener('click', closeModal);
    actions.append(done);
    card.append(p, actions);
  }

  function shell(title) {
    modal.replaceChildren();
    modal.hidden = false;
    modal.setAttribute('aria-label', String(title || 'Skill'));
    const card = el('div', 'skill-modal-card');
    const heading = document.createElement('h2');
    heading.textContent = String(title || 'Skill');
    card.append(heading);
    modal.append(card);
    return card;
  }

  function cancelGenerate() {
    cancelRequested = true;
    const cancel = modal && modal.querySelector('.skill-cancel');
    if (cancel) cancel.disabled = true;
    if (activeAbort) activeAbort.abort();
    showCancelled();
  }

  async function deletePreview(btn) {
    if (!preview || !preview.slug) return;
    if (btn.dataset.sure !== '1') {
      btn.dataset.sure = '1';
      btn.textContent = 'Really delete?';
      setTimeout(() => {
        if (btn.isConnected && btn.dataset.sure === '1') {
          btn.dataset.sure = '';
          btn.textContent = 'Delete';
        }
      }, 3000);
      return;
    }
    try {
      const slug = preview.slug;
      await api('/skills/' + encodeURIComponent(slug), 'DELETE');
      preview = null;
      closeModal();
      say('Deleted ' + slug);
      if (isSkillsDrawerOpen()) loadSkillList();
      else refreshBadgeQuiet();
    } catch (err) {
      say((err && err.message) || 'Couldn’t delete the skill');
    }
  }

  async function writeClipboard(text, ok, fail) {
    const value = String(text || '');
    if (!value) { say(fail || 'Nothing to copy'); return; }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
        say(ok);
        return;
      }
    } catch { /* clipboard can reject without a gesture */ }
    say(fail || 'Couldn’t copy');
  }

  async function markdownFor(skill) {
    const inline = skillMarkdown(skill);
    if (inline) return inline;
    if (!skill || !skill.slug || typeof api !== 'function') return '';
    const data = await api('/skills/' + encodeURIComponent(skill.slug));
    const detail = (data && data.skill) || data || {};
    return skillMarkdown(detail);
  }

  async function copySkillMarkdown(skill) {
    try {
      const md = await markdownFor(skill);
      await writeClipboard(md, 'SKILL.md copied', 'Couldn’t copy SKILL.md');
    } catch (err) {
      say((err && err.message) || 'Couldn’t copy SKILL.md');
    }
  }

  async function saveZip(slug) {
    if (!slug || typeof downloadSkillZip !== 'function') {
      say('Couldn’t download the skill');
      return;
    }
    try {
      await downloadSkillZip(slug);
      say('Downloaded ' + slug + '.zip');
    } catch (err) {
      say((err && err.message) || 'Couldn’t download the skill');
    }
  }

  function appendDelivery(actions, skill) {
    const slug = (skill && skill.slug) || '';
    const zipBtn = button('Download .zip', 'btn skill-download');
    zipBtn.addEventListener('click', () => { saveZip(slug); });
    const copyMd = button('Copy SKILL.md', 'btn');
    copyMd.addEventListener('click', () => { copySkillMarkdown(skill); });
    const copyStarter = button('Copy starter prompt', 'btn');
    copyStarter.addEventListener('click', () => {
      writeClipboard(buildStarterPrompt(slug), 'Starter prompt copied', 'Couldn’t copy the starter prompt');
    });
    actions.append(zipBtn, copyMd, copyStarter);
    return actions;
  }

  function isModalOpen() {
    return !!(modal && !modal.hidden);
  }

  function closeModal() {
    if (modal) modal.hidden = true;
    if (!jobBusy && modal) modal.dataset.view = '';
  }

  function isSkillsDrawerOpen() {
    return !!(drawer && !drawer.hidden);
  }

  function syncScrim() {
    const scrim = q('#scrim');
    if (!scrim) return;
    const itemDrawer = q('#drawer');
    const itemOpen = !!(itemDrawer && !itemDrawer.hidden);
    scrim.hidden = !(isSkillsDrawerOpen() || itemOpen);
  }

  function closeSkillsDrawer() {
    if (drawer) drawer.hidden = true;
    syncScrim();
  }

  async function openSkillsDrawer() {
    if (!drawer) return;
    drawer.setAttribute('aria-label', 'Saved skills');
    drawer.hidden = false;
    syncScrim();
    renderDrawerMessage('Loading skills…');
    await loadSkillList();
  }

  function setSkillCount(n) {
    const badge = q('#n-skills');
    if (badge) badge.textContent = String(n);
  }

  async function refreshBadgeQuiet() {
    try {
      const data = await api('/skills');
      if (Array.isArray(data && data.skills)) setSkillCount(data.skills.length);
    } catch { /* the badge is optional */ }
  }

  async function loadSkillList() {
    if (!drawer) return;
    const gen = ++listGen;
    try {
      const data = await api('/skills');
      if (gen !== listGen) return;
      const skills = Array.isArray(data && data.skills) ? data.skills : [];
      setSkillCount(skills.length);
      if (isSkillsDrawerOpen()) renderSkills(skills);
    } catch (err) {
      if (gen !== listGen || !isSkillsDrawerOpen()) return;
      renderDrawerMessage((err && err.message) || 'Couldn’t load skills');
    }
  }

  function drawerHead() {
    const head = el('div', 'skills-head');
    const heading = document.createElement('h2');
    heading.textContent = 'Skills';
    const close = button('Close', 'ghost');
    close.addEventListener('click', closeSkillsDrawer);
    head.append(heading, close);
    return head;
  }

  function renderDrawerMessage(message) {
    if (!drawer) return;
    drawer.replaceChildren(drawerHead());
    const p = el('p', 'skills-empty');
    p.textContent = message;
    drawer.append(p);
  }

  function renderSkills(skills) {
    drawer.replaceChildren(drawerHead());
    const list = el('div', 'skills-list');
    if (!skills.length) {
      const empty = el('p', 'skills-empty');
      empty.textContent = 'No skills yet. Select saved sites and create one.';
      list.append(empty);
    } else {
      for (const skill of skills) list.append(skillRow(skill));
      const hint = el('p', 'skill-local-hint');
      hint.textContent = LOCAL_SKILL_HINT;
      list.append(hint);
    }
    drawer.append(list);
  }

  function skillRow(skill) {
    const row = el('article', 'skill-row');
    const top = el('div', 'skill-row-top');
    const heading = document.createElement('h3');
    heading.textContent = skillTitle(skill);
    top.append(heading, synthesisBadge(skill));
    const slug = el('p', 'skill-slug');
    slug.textContent = skill.slug || '';
    const actions = el('div', 'skill-actions');
    if (skill.slug) {
      appendDelivery(actions, skill);
      const view = button('View SKILL.md', 'btn');
      view.addEventListener('click', () => { toggleSkillMd(skill, row, view); });
      const del = button('Delete', 'btn danger');
      del.addEventListener('click', () => { deleteListed(skill, del); });
      actions.append(view, del);
    }
    row.append(top, slug, actions);
    return row;
  }

  async function toggleSkillMd(skill, row, viewBtn) {
    const existing = row.querySelector('.skill-preview');
    if (existing) {
      existing.remove();
      viewBtn.textContent = 'View SKILL.md';
      return;
    }
    viewBtn.textContent = 'Hide SKILL.md';
    const box = el('div', 'skill-preview');
    const pre = el('pre', 'skill-md');
    pre.textContent = 'Loading…';
    box.append(pre);
    row.append(box);
    try {
      const data = await api('/skills/' + encodeURIComponent(skill.slug));
      const detail = (data && data.skill) || data || {};
      const md = skillMarkdown(detail);
      pre.textContent = md || 'This skill has no SKILL.md yet.';
    } catch (err) {
      pre.textContent = (err && err.message) || 'Couldn’t load SKILL.md';
    }
  }

  async function deleteListed(skill, btn) {
    if (btn.dataset.sure !== '1') {
      btn.dataset.sure = '1';
      btn.textContent = 'Really delete?';
      setTimeout(() => {
        if (btn.isConnected && btn.dataset.sure === '1') {
          btn.dataset.sure = '';
          btn.textContent = 'Delete';
        }
      }, 3000);
      return;
    }
    try {
      await api('/skills/' + encodeURIComponent(skill.slug), 'DELETE');
      say('Deleted ' + skill.slug);
      if (preview && preview.slug === skill.slug) {
        preview = null;
        closeModal();
      }
      if (isSkillsDrawerOpen()) await loadSkillList();
      else await refreshBadgeQuiet();
    } catch (err) {
      say((err && err.message) || 'Couldn’t delete the skill');
    }
  }

  function onKey(event) {
    if (event.key !== 'Escape') return;
    if (isModalOpen()) {
      closeModal();
      return;
    }
    if (isSkillsDrawerOpen()) closeSkillsDrawer();
  }

  function onScrim() {
    if (isSkillsDrawerOpen()) closeSkillsDrawer();
  }

  function bindGlobal() {
    if (typeof document === 'undefined') return;
    document.addEventListener('keydown', onKey);
    const scrim = q('#scrim');
    if (scrim) scrim.addEventListener('click', onScrim);
  }

  return {
    isSelecting,
    isSelected,
    toggleSelect,
    enterSelectMode,
    exitSelectMode,
    syncItems,
    openSkillsDrawer,
    isSkillsDrawerOpen,
    closeSkillsDrawer,
    checkActiveJob: async () => null,
    isModalOpen,
    closeModal,
  };
}
