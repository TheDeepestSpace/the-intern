'use strict';
// Pure logic for cross-repo scheduled jobs (the-intern/docs/repo-schedules.md):
// validate a repo's `.intern/schedules.yaml`, decide which jobs are due, and
// plan one collector tick. No I/O: the collector feeds it file text and state.
const YAML = require('yaml');

const SCHEDULES_PATH = '.intern/schedules.yaml';
const BACKENDS = ['claude', 'codex', 'agy'];
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PROMPT_PATH_RE = /^(?!\/)(?!.*\.\.)[\w.\/-]+$/;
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
      if (!['name', 'cron', 'prompt_file', 'backend', 'model', 'timeout', 'skip_if_pr_open'].includes(k)) errors.push(`${w}: unknown key "${k}" (secrets, access and repos cannot be declared)`);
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
    if (j.skip_if_pr_open !== undefined && typeof j.skip_if_pr_open !== 'boolean') errors.push(`${w}.skip_if_pr_open: boolean`);
    jobs.push({
      name: j.name, cron: j.cron, promptFile: j.prompt_file,
      backend: j.backend || null, model: j.model || null,
      timeoutMinutes: timeout, skipIfPrOpen: j.skip_if_pr_open !== false,
    });
  });
  return errors.length ? { jobs: [], errors } : { jobs, errors: [] };
}

const jobKey = (repo, name) => `${repo}#${name}`;

// state: { [jobKey]: { lastFire, firedAt, outcome } } where lastFire is the
// cron fire time (ms) already handled. A job is due when its latest fire time
// is newer than lastFire. Several missed fires coalesce into one run; a fire
// older than MAX_LATENESS_MS is recorded as missed instead of run.
function dueDecision(job, entry, now) {
  const fire = lastFireAt(job.cron, now);
  if (fire === null) return { action: 'none' };
  if (entry && entry.lastFire >= fire) return { action: 'none' };
  if (now - fire > MAX_LATENESS_MS) return { action: 'missed', fire };
  return { action: 'run', fire };
}

// repos: [{ repo, defaultBranch, file: {text}|{absent:true}, openJobPrs: Set<name> }]
// Returns { dispatches, state, reports } — state is a new object; reports are
// owner-facing strings (invalid files, cap hits, missed runs).
function planTick({ repos, state = {}, now = Date.now(), maxJobsPerTick = 5 }) {
  const next = { ...state };
  const dispatches = [];
  const reports = [];
  for (const r of repos) {
    if (!r.file || r.file.absent) continue;
    const { jobs, errors } = parseSchedulesFile(r.file.text);
    if (errors.length) { reports.push(`${r.repo}: invalid ${SCHEDULES_PATH} on ${r.defaultBranch}: ${errors.join('; ')}`); continue; }
    for (const job of jobs) {
      const key = jobKey(r.repo, job.name);
      const d = dueDecision(job, state[key], now);
      if (d.action === 'none') continue;
      if (d.action === 'missed') {
        next[key] = { lastFire: d.fire, firedAt: null, outcome: 'missed' };
        reports.push(`${key}: missed fire at ${new Date(d.fire).toISOString()} (older than ${MAX_LATENESS_MS / 3600000}h)`);
        continue;
      }
      if (job.skipIfPrOpen && r.openJobPrs && r.openJobPrs.has(job.name)) {
        next[key] = { lastFire: d.fire, firedAt: null, outcome: 'skipped-open-pr' };
        continue;
      }
      if (dispatches.length >= maxJobsPerTick) { reports.push(`${key}: deferred, cap of ${maxJobsPerTick} jobs per tick reached`); continue; }
      next[key] = { lastFire: d.fire, firedAt: now, outcome: 'dispatched' };
      dispatches.push({
        key, repo: r.repo, ref: r.defaultBranch, job: job.name, fire: d.fire,
        promptFile: job.promptFile, backend: job.backend, model: job.model,
        timeoutMinutes: job.timeoutMinutes,
        concurrency: `repo-schedule-${key}`,
      });
    }
  }
  return { dispatches, state: next, reports };
}

module.exports = { SCHEDULES_PATH, parseCron, lastFireAt, minIntervalMinutes, parseSchedulesFile, dueDecision, planTick, jobKey };
