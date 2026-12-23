'use strict';
// Pure logic for cross-repo scheduled jobs (the-intern/docs/repo-schedules.md):
// validate a repo's `.the-intern/schedules.yaml`, decide which jobs are due, and
// plan one collector tick. No I/O: the collector feeds it file text and state.
const YAML = require('yaml');

const SCHEDULES_PATH = '.the-intern/schedules.yaml';
const BACKENDS = ['claude', 'codex', 'agy'];
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PROMPT_PATH_RE = /^(?!\/)(?!.*\.\.)[\w.\/-]+$/;
const ACCESS_LEVELS = ['read', 'read/write'];
const DEFAULT_ACCESS = 'read';
const DEFAULT_TIMEOUT_MIN = 60;
const MAX_TIMEOUT_MIN = 360;
const MAX_JOBS_PER_REPO = 10;
const MAX_LATENESS_MS = 6 * 3600 * 1000; // a fire time older than this is missed, not caught up
const MIN_INTERVAL_MIN = 60;             // the collector ticks hourly

function parseTimeoutMinutes(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  const m = /^(\d+)(m|h)$/.exec(String(v));
  if (!m) return null;
  return Number(m[1]) * (m[2] === 'h' ? 60 : 1);
}

const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function parseField(src, [lo, hi], isDow) {
  const out = new Set();
  for (const part of src.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`bad cron field "${src}"`);
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) throw new Error(`bad cron step in "${src}"`);
    let a, b;
    if (m[1] === '*') [a, b] = [lo, hi];
    else if (m[1].includes('-')) [a, b] = m[1].split('-').map(Number);
    else { a = Number(m[1]); b = m[2] === undefined ? a : hi; }
    if (isDow && a === 7) a = 0;
    if (isDow && b === 7 && a !== 0) b = 6;
    if (a < lo || b > hi || a > b) throw new Error(`cron value out of range in "${src}"`);
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return out;
}

// Standard 5-field UTC cron (*, lists, ranges, steps; no names/macros).
function parseCron(expr) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron must have 5 fields');
  const f = parts.map((p, i) => parseField(p, FIELD_RANGES[i], i === 4));
  return { min: f[0], hour: f[1], dom: f[2], mon: f[3], dow: f[4], domStar: parts[2].startsWith('*'), dowStar: parts[4].startsWith('*') };
}

function matches(c, d) {
  if (!c.min.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours()) || !c.mon.has(d.getUTCMonth() + 1)) return false;
  const dom = c.dom.has(d.getUTCDate());
  const dow = c.dow.has(d.getUTCDay());
  // POSIX: if both day fields are restricted, either may match.
  if (!c.domStar && !c.dowStar) return dom || dow;
  return dom && dow;
}

// Latest fire time <= now (epoch ms, minute-aligned), searching back 8 days; null if none.
function lastFireAt(cron, now) {
  const c = typeof cron === 'string' ? parseCron(cron) : cron;
  let t = Math.floor(now / 60000) * 60000;
  for (let i = 0; i < 8 * 24 * 60; i++, t -= 60000) if (matches(c, new Date(t))) return t;
  return null;
}

// Smallest gap between consecutive fires over the next week (rejects */5-style spam).
function minIntervalMinutes(cron) {
  const c = parseCron(cron);
  let prev = null, min = Infinity;
  for (let i = 0, t = Date.UTC(2030, 0, 1); i < 8 * 24 * 60; i++, t += 60000) {
    if (!matches(c, new Date(t))) continue;
    if (prev !== null) min = Math.min(min, i - prev);
    prev = i;
  }
  return min;
}

// Returns { jobs: [normalised], errors: [string] }. Any error means the whole
// file is rejected (fail closed) and reported to the owner.
function parseSchedulesFile(text) {
  const errors = [];
  let doc;
  try { doc = YAML.parse(text); } catch (e) { return { jobs: [], errors: [`invalid YAML: ${e.message.split('\n')[0]}`] }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { jobs: [], errors: ['top level must be a mapping'] };
  for (const k of Object.keys(doc)) if (!['version', 'jobs'].includes(k)) errors.push(`unknown top-level key "${k}"`);
  if (doc.version !== 1) errors.push('version must be 1');
  if (!Array.isArray(doc.jobs) || doc.jobs.length === 0) { errors.push('jobs must be a non-empty list'); return { jobs: [], errors }; }
  if (doc.jobs.length > MAX_JOBS_PER_REPO) errors.push(`at most ${MAX_JOBS_PER_REPO} jobs per repo`);
  const seen = new Set();
  const jobs = [];
  doc.jobs.forEach((j, i) => {
    const w = `jobs[${i}]`;
    if (!j || typeof j !== 'object' || Array.isArray(j)) { errors.push(`${w}: must be a mapping`); return; }
    for (const k of Object.keys(j)) {
      if (!['name', 'cron', 'prompt_file', 'backend', 'model', 'timeout', 'skip_if_pr_open', 'access'].includes(k)) errors.push(`${w}: unknown key "${k}" (secrets and other repos cannot be declared)`);
    }
    if (typeof j.name !== 'string' || !NAME_RE.test(j.name)) errors.push(`${w}.name: lowercase letters, digits, - or _`);
    else if (seen.has(j.name)) errors.push(`${w}.name: duplicate "${j.name}"`);
    else seen.add(j.name);
    try {
      if (minIntervalMinutes(j.cron) < MIN_INTERVAL_MIN) errors.push(`${w}.cron: must fire at most hourly`);
    } catch (e) { errors.push(`${w}.cron: ${e.message}`); }
    if (typeof j.prompt_file !== 'string' || !PROMPT_PATH_RE.test(j.prompt_file)) errors.push(`${w}.prompt_file: relative path inside the repo`);
    if (j.backend !== undefined && !BACKENDS.includes(j.backend)) errors.push(`${w}.backend: one of ${BACKENDS.join('|')}`);
    if (j.model !== undefined && (typeof j.model !== 'string' || !/^[\w.\-]+$/.test(j.model))) errors.push(`${w}.model: invalid`);
    let timeout = DEFAULT_TIMEOUT_MIN;
    if (j.timeout !== undefined) {
      timeout = parseTimeoutMinutes(j.timeout);
      if (!timeout || timeout < 1 || timeout > MAX_TIMEOUT_MIN) { errors.push(`${w}.timeout: 1m..${MAX_TIMEOUT_MIN}m`); timeout = DEFAULT_TIMEOUT_MIN; }
    }
    if (j.access !== undefined && !ACCESS_LEVELS.includes(j.access)) errors.push(`${w}.access: one of ${ACCESS_LEVELS.join('|')}`);
    if (j.skip_if_pr_open !== undefined && typeof j.skip_if_pr_open !== 'boolean') errors.push(`${w}.skip_if_pr_open: boolean`);
    jobs.push({
      name: j.name, cron: j.cron, promptFile: j.prompt_file,
      backend: j.backend || null, model: j.model || null,
      timeoutMinutes: timeout, access: j.access || DEFAULT_ACCESS, skipIfPrOpen: j.skip_if_pr_open !== false,
    });
  });
  return errors.length ? { jobs: [], errors } : { jobs, errors: [] };
}

const jobKey = (repo, name) => `${repo}#${name}`;
const INVALID_KEY = '_invalid'; // { [repo]: error-set string }; job keys all contain '#', so no collision

// state: { [jobKey]: { lastFire, firedAt, outcome, pr } } where lastFire is the
// cron fire time (ms) already handled, firedAt when it was handled, outcome
// what happened (dispatched | skipped-open-pr | missed | dispatch-failed) and
// pr the number of the PR the run opened (null until found). A job is due when
// its latest fire time is newer than lastFire. Several missed fires coalesce
// into one run; a fire older than MAX_LATENESS_MS is recorded as missed.
function dueDecision(job, entry, now) {
  const fire = lastFireAt(job.cron, now);
  if (fire === null) return { action: 'none' };
  if (entry && entry.lastFire >= fire) return { action: 'none' };
  if (now - fire > MAX_LATENESS_MS) return { action: 'missed', fire };
  return { action: 'run', fire };
}

// PR conventions the job's prompt is told to follow (fallback detection).
const branchPrefix = (name) => `intern/${name}/`;
const labelName = (name) => `intern-job:${name}`;
const matchesJob = (pr, name) => String(pr.head || '').startsWith(branchPrefix(name)) || (pr.labels || []).includes(labelName(name));

// The PR a run opened: newest PR created at/after the fire that matches the convention.
function findRunPr(prs, name, sinceMs) {
  const hits = (prs || []).filter((p) => matchesJob(p, name) && Date.parse(p.createdAt) >= sinceMs);
  hits.sort((a, b) => b.number - a.number);
  return hits.length ? hits[0].number : null;
}

// Open PR for this job: the recorded number first, else the branch/label fallback.
function hasOpenPr(entry, prs, name) {
  const list = prs || [];
  if (entry && entry.pr) {
    const rec = list.find((p) => p.number === entry.pr);
    if (rec) return rec.state === 'open';
    // Not in the recent window the collector fetched: it is old; the fallback decides.
  }
  return list.some((p) => p.state === 'open' && matchesJob(p, name));
}

// repos: [{ repo, defaultBranch, file: {text}|{absent:true}|{error}, prs: [{number, state, head, labels, createdAt}] }]
// (only allowlisted repos: agentic.yaml repo_schedules.repos). Returns
// { dispatches, state, reports } — state is a new object; reports are
// owner-facing strings (invalid files, cap hits, missed runs).
function planTick({ repos, state = {}, now = Date.now(), maxJobsPerTick = 5 }) {
  const next = { ...state };
  const invalid = { ...(state[INVALID_KEY] || {}) };
  const dispatches = [];
  const reports = [];
  const live = new Set(repos.map((r) => r.repo));
  for (const k of Object.keys(next)) if (k !== INVALID_KEY && !live.has(k.slice(0, k.indexOf('#')))) delete next[k];
  for (const k of Object.keys(invalid)) if (!live.has(k)) delete invalid[k];
  const prune = (repo, keep) => {
    for (const k of Object.keys(next)) if (k !== INVALID_KEY && k.startsWith(`${repo}#`) && !keep.has(k)) delete next[k];
  };
  for (const r of repos) {
    if (!r.file || r.file.error) continue; // unreadable this tick: keep state, retry next tick
    if (r.file.absent) { prune(r.repo, new Set()); delete invalid[r.repo]; continue; }
    const { jobs, errors } = parseSchedulesFile(r.file.text);
    if (errors.length) {
      // Once per distinct error set, not hourly.
      const sig = errors.join('; ');
      if (invalid[r.repo] !== sig) {
        invalid[r.repo] = sig;
        reports.push(`${r.repo}: invalid ${SCHEDULES_PATH} on ${r.defaultBranch}: ${sig}`);
      }
      continue;
    }
    delete invalid[r.repo];
    prune(r.repo, new Set(jobs.map((j) => jobKey(r.repo, j.name))));
    for (const job of jobs) {
      const key = jobKey(r.repo, job.name);
      // Record the PR the last run opened, once it shows up.
      const prev = next[key];
      if (prev && prev.outcome === 'dispatched' && !prev.pr && prev.firedAt) {
        const pr = findRunPr(r.prs, job.name, prev.firedAt);
        if (pr) next[key] = { ...prev, pr };
      }
      const d = dueDecision(job, state[key], now);
      if (d.action === 'none') continue;
      const old = next[key];
      if (d.action === 'missed') {
        next[key] = { lastFire: d.fire, firedAt: null, outcome: 'missed', pr: old?.pr ?? null };
        reports.push(`${key}: missed fire at ${new Date(d.fire).toISOString()} (older than ${MAX_LATENESS_MS / 3600000}h)`);
        continue;
      }
      if (job.skipIfPrOpen && hasOpenPr(old, r.prs, job.name)) {
        next[key] = { lastFire: d.fire, firedAt: null, outcome: 'skipped-open-pr', pr: old?.pr ?? null };
        continue;
      }
      if (dispatches.length >= maxJobsPerTick) { reports.push(`${key}: deferred, cap of ${maxJobsPerTick} jobs per tick reached`); continue; }
      next[key] = { lastFire: d.fire, firedAt: now, outcome: 'dispatched', pr: null };
      dispatches.push({
        key, repo: r.repo, ref: r.defaultBranch, job: job.name, fire: d.fire,
        promptFile: job.promptFile, backend: job.backend, model: job.model,
        timeoutMinutes: job.timeoutMinutes, access: job.access,
        concurrency: `repo-schedule-${key}`,
      });
    }
  }
  if (Object.keys(invalid).length) next[INVALID_KEY] = invalid; else delete next[INVALID_KEY];
  return { dispatches, state: next, reports };
}

// A dispatch that could not be fired: record it (the slot is not retried, at-most-once).
function markDispatchFailed(state, key) {
  return state[key] ? { ...state, [key]: { ...state[key], outcome: 'dispatch-failed' } } : state;
}

module.exports = {
  SCHEDULES_PATH, INVALID_KEY, parseCron, lastFireAt, minIntervalMinutes, parseSchedulesFile, dueDecision, planTick, jobKey,
  markDispatchFailed, findRunPr, hasOpenPr, branchPrefix, labelName,
};
