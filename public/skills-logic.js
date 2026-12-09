// DOM-free selection, snip-link, copy, and job-state helpers for the skill creator.
// Snip linking matches Contract §2: itemId, else (itemId == null and url or host).

export const MAX_SITES = 20;
export const SOFT_WARN_SITES = 15;

const ESCAPE_HTML = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function asIdSet(selected) {
  if (selected instanceof Set) return selected;
  if (selected == null || typeof selected === 'string') return new Set();
  if (typeof selected[Symbol.iterator] === 'function') return new Set(selected);
  return new Set();
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function selectedItems(selectedSet, savedItems) {
  const byId = new Map();
  for (const item of asList(savedItems)) {
    if (item && item.id != null && !byId.has(item.id)) byId.set(item.id, item);
  }
  const items = [];
  for (const id of asIdSet(selectedSet)) {
    if (byId.has(id)) items.push(byId.get(id));
  }
  return items;
}

export function pruneSelection(selectedSet, savedItems) {
  const present = new Set();
  for (const item of asList(savedItems)) {
    if (item && item.id != null) present.add(item.id);
  }
  const next = new Set();
  for (const id of asIdSet(selectedSet)) {
    if (present.has(id)) next.add(id);
  }
  return next;
}

function snipLinks(snip, item) {
  if (!snip || !item) return false;
  if (snip.itemId === item.id) return true;
  if (snip.itemId == null && (snip.sourceUrl === item.url || snip.sourceHost === item.host)) return true;
  return false;
}

export function summarizeSelection(selectedSet, savedItems, snips = []) {
  const items = selectedItems(selectedSet, savedItems);
  let pendingCount = 0;
  let partialCount = 0;
  let failedCount = 0;
  for (const item of items) {
    // `running` is still in flight, same warning bucket as `pending`.
    if (item.enrich === 'pending' || item.enrich === 'running') pendingCount += 1;
    else if (item.enrich === 'partial') partialCount += 1;
    else if (item.enrich === 'failed') failedCount += 1;
  }
  const linkedIds = new Set();
  let anonymous = 0;
  for (const snip of asList(snips)) {
    if (!items.some(item => snipLinks(snip, item))) continue;
    if (snip && snip.id != null) linkedIds.add(snip.id);
    else anonymous += 1;
  }
  const count = items.length;
  return {
    count,
    overSoftLimit: count > SOFT_WARN_SITES,
    overHardLimit: count > MAX_SITES,
    partialCount,
    pendingCount,
    failedCount,
    linkedSnipCount: linkedIds.size + anonymous,
    canGenerate: count >= 1 && count <= MAX_SITES,
  };
}

export function selectionWarning(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const count = Number(summary.count) || 0;
  const pending = Number(summary.pendingCount) || 0;
  const partial = Number(summary.partialCount) || 0;
  const failed = Number(summary.failedCount) || 0;
  const parts = [];
  if (summary.overHardLimit) parts.push(`Too many sites (${count}). A skill can include at most ${MAX_SITES}.`);
  else if (summary.overSoftLimit) parts.push(`${count} sites selected. Skills read best with ${SOFT_WARN_SITES} or fewer.`);
  const capture = [];
  if (pending) capture.push(`${pending} still capturing`);
  if (partial) capture.push(`${partial} partly captured`);
  if (failed) capture.push(`${failed} couldn’t be read`);
  if (capture.length) parts.push(capture.join(', '));
  return parts.join(' · ');
}

export function buildStarterPrompt(slug) {
  return 'Use my ' + slug + ' skill (together with ui-design for states and checks) to design and build: ';
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ESCAPE_HTML[ch]);
}

function skippedNote(coverage) {
  const list = Array.isArray(coverage.skipped) ? coverage.skipped : null;
  const n = list ? list.length : (Number(coverage.skipped) || 0);
  if (!n) return '';
  let reason = 'no capture data';
  if (list && list.length) {
    const reasons = [];
    for (const row of list) {
      const text = row && row.reason != null ? String(row.reason).trim() : '';
      if (text && !reasons.includes(text)) reasons.push(text);
    }
    if (reasons.length) reason = reasons.join(', ');
  }
  return `${n} skipped (${reason})`;
}

export function formatCoverageNote(coverage) {
  if (!coverage || typeof coverage !== 'object') return '';
  const visual = Number(coverage.visual) || 0;
  const meta = Number(coverage.metadataOnly) || 0;
  const skipped = skippedNote(coverage);
  const skippedN = Array.isArray(coverage.skipped) ? coverage.skipped.length : (Number(coverage.skipped) || 0);
  const total = coverage.total == null ? visual + meta + skippedN : (Number(coverage.total) || 0);
  const parts = [`${visual} of ${total} ${total === 1 ? 'site' : 'sites'} visual`];
  if (meta > 0) parts.push(`${meta} metadata only`);
  if (skipped) parts.push(skipped);
  return parts.join(' · ');
}

function sitePhrase(itemCount) {
  const n = Number.isFinite(itemCount) ? itemCount : (Number(itemCount) || 0);
  return `${n} ${n === 1 ? 'site' : 'sites'}`;
}

const RUNNING_STAGE = {
  staging: 'Preparing',
  synthesizing: 'Writing the style skill for',
  validating: 'Checking the skill for',
  saving: 'Saving the draft for',
};

export function formatActiveJob(job) {
  if (!job || typeof job !== 'object') return '';
  const sites = sitePhrase(job.itemCount);
  if (job.status === 'cancelled') return 'Cancelled';
  if (job.status === 'error') {
    const detail = job.error == null ? '' : String(job.error).trim();
    return detail ? `Couldn’t create the skill. ${detail}` : 'Couldn’t create the skill.';
  }
  if (job.status === 'done') {
    const slug = job.result && job.result.slug ? String(job.result.slug) : '';
    return slug ? `Ready · ${slug}` : 'Ready to review';
  }
  if (job.status === 'running') {
    const stage = job.stage == null ? '' : String(job.stage);
    if (stage === 'staging') return `Preparing ${sites}…`;
    const verb = RUNNING_STAGE[stage];
    if (verb) return `${verb} ${sites}…`;
    if (stage) return `Working on ${sites} (${stage})…`;
    return `Working on ${sites}…`;
  }
  return '';
}

export function runningJobId(job) {
  if (!job || typeof job !== 'object') return null;
  return job.id || job.jobId || null;
}

// A new generate id wins. With no new id, a running job is the 409 conflict:
// cancel if the user already cancelled, attach only in AI mode, otherwise surface the error.
export function settleGenerate({ mode, cancelRequested, jobId, activeJob } = {}) {
  const started = jobId || null;
  if (started) {
    return cancelRequested ? { action: 'cancel', id: started } : { action: 'poll', id: started };
  }
  const existing = activeJob && activeJob.status === 'running' ? runningJobId(activeJob) : null;
  if (existing && cancelRequested) return { action: 'cancel', id: existing };
  if (existing && mode === 'ai') return { action: 'present', id: existing };
  return { action: 'error', id: null };
}

export const POLL_TRANSIENT_LIMIT = 3;

export function pollFailureAction(consecutiveFailures) {
  const failures = (Number(consecutiveFailures) || 0) + 1;
  return { failures, retry: failures < POLL_TRANSIENT_LIMIT };
}
