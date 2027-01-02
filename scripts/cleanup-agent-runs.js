#!/usr/bin/env node
// Agent-run cleanup (issue #425) — the `cleanup-runs` job of nightly-crawl.yml.
//
// This repo is public, and its agent workflows work on private repos: their
// runs (logs, job names, artifacts) can expose private content. Instead of a
// repo-wide 1-day Actions retention (which also deletes CI runs on PRs), this
// deletes whole workflow runs — DELETE /repos/{o}/{r}/actions/runs/{id} — of
// the workflows in CLEAN_WORKFLOWS only, once they are completed and older
// than `agent_run_min_age_minutes` (agentic.yaml, nightly_crawl settings).
//
// Runs with the job's own GITHUB_TOKEN (actions: write) and no other secret;
// it never runs agent code and prints counts only, never run titles or logs.
'use strict';
const fs = require('node:fs');

const GH_API = 'https://api.github.com';
const FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_MIN_AGE_MINUTES = 60;
const DELETE_DELAY_MS = 200; // stay clear of the secondary (mutation) rate limit
const MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000; // longer than this: stop, next night continues
const MAX_RATE_LIMIT_RETRIES = 3;

// Workflow files whose runs are deleted: anything whose logs, job names or
// artifacts can carry private-repo content or agent output.
const CLEAN_WORKFLOWS = [
  'dispatcher.yml', // agent sessions on any served repo
  'specage.yml', // agent sessions (commit trigger)
  'telegram-session.yml', // agent sessions from Telegram
  'security-researcher.yml', // scheduled LLM session on a (private) project
  'dead-code-hunter.yml', // scheduled LLM session on a (private) project
  'optimizer.yml', // scheduled LLM session on a (private) project
  'nightly-crawl.yml', // review agents; matrix job names carry repo/PR titles
  'repo-schedules.yml', // logs private repo/job keys it dispatches
  'usage-limit-poller.yml', // logs the target repo#issue it re-fires
  'cleanup-data-branches.yml', // logs private repo#issue of deleted branches
];
// Workflow files that are deliberately never cleaned (CI, image builds, PR
// checks, public-only jobs). Every file in .github/workflows must be in
// exactly one of the two lists (cleanup-agent-runs.test.js), so a new
// workflow forces a decision.
const KEEP_WORKFLOWS = [
  'ci.yaml',
  'docker-build.yml',
  'docker-image.yml',
  'pr-review-gate.yml',
  'trigger-coderabbit-for-bot-prs.yml',
  'deploy-worker.yml',
  'update-model-list.yml',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseNextLink(linkHeader) {
  const m = linkHeader && linkHeader.match(/<([^>]+)>;\s*rel="next"/);
  return m ? m[1] : null;
}

function header(res, name) {
  return res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
}

// ms to wait before retrying a rate-limited response, or null if `res` is not
// a rate-limit response.
function rateLimitWaitMs(res, now) {
  if (res.status !== 403 && res.status !== 429) return null;
  const retryAfter = Number(header(res, 'retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  if (header(res, 'x-ratelimit-remaining') === '0') {
    const reset = Number(header(res, 'x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) return Math.max(reset * 1000 - now, 0) + 1000;
  }
  return res.status === 429 ? 60_000 : null;
}

class RateLimitError extends Error {}

// fetch with rate-limit handling: waits and retries a limited response;
// throws RateLimitError when the wait is too long or retries run out.
async function ghFetch(token, url, { method = 'GET' } = {}, deps = {}) {
  const { fetchImpl = fetch, sleep: sleepFn = sleep, now = Date.now } = deps;
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url.startsWith('http') ? url : `${GH_API}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'the-intern-bot-run-cleanup',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const wait = rateLimitWaitMs(res, now());
    if (wait === null) return res;
    if (wait > MAX_RATE_LIMIT_WAIT_MS || attempt >= MAX_RATE_LIMIT_RETRIES) {
      throw new RateLimitError(`rate limited (${res.status}) on ${method}`);
    }
    await sleepFn(wait);
  }
}

// Every completed run of one workflow file, all pages. Collected in full
// before anything is deleted: deleting while paging would shift the pages.
async function listCompletedRuns(token, repo, workflow, deps = {}) {
  const runs = [];
  let next = `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?status=completed&per_page=100`;
  while (next) {
    const res = await ghFetch(token, next, {}, deps);
    if (!res.ok) {
      const err = new Error(`listing runs failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const page = await res.json();
    runs.push(...(page.workflow_runs || []));
    next = parseNextLink(header(res, 'link'));
  }
  return runs;
}

// The run's last activity: `updated_at` is when a completed run finished.
function runTime(run) {
  const t = Date.parse(run.updated_at || run.run_started_at || run.created_at || '');
  return Number.isFinite(t) ? t : null;
}

// Pure selection: which of `runs` may be deleted. Only runs of an allowlisted
// workflow file, `completed`, finished at least `minAgeMs` ago, and never the
// current run. A run without a usable timestamp or path is kept.
function selectRuns(runs, { now, minAgeMs, currentRunId, workflows = CLEAN_WORKFLOWS }) {
  const allowed = new Set(workflows.map((w) => `.github/workflows/${w}`));
  const selected = [];
  const skipped = { notAllowlisted: 0, notCompleted: 0, tooYoung: 0, current: 0 };
  for (const run of runs) {
    // `path` can carry an `@ref` suffix for runs of a non-default ref.
    const file = String(run.path || '').split('@')[0];
    if (!allowed.has(file)) skipped.notAllowlisted++;
    else if (run.status !== 'completed') skipped.notCompleted++;
    else if (currentRunId && String(run.id) === String(currentRunId)) skipped.current++;
    else if (runTime(run) === null || now - runTime(run) < minAgeMs) skipped.tooYoung++;
    else selected.push(run);
  }
  return { selected, skipped };
}

function minAgeMinutes(env, settings = {}) {
  for (const raw of [env.AGENT_RUN_MIN_AGE_MINUTES, settings.agent_run_min_age_minutes]) {
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
    console.warn(`::warning::Ignoring invalid agent run min age "${raw}".`);
  }
  return DEFAULT_MIN_AGE_MINUTES;
}

function loadSettings() {
  return require('./lib/job-settings.js').jobSettings('nightly-crawl');
}

async function cleanup(env = process.env, deps = {}) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error('GH_TOKEN and GITHUB_REPOSITORY are required');
  const dryRun = env.DRY_RUN === 'true';
  const now = (deps.now || Date.now)();
  const sleepFn = deps.sleep || sleep;
  const workflows = deps.workflows || CLEAN_WORKFLOWS;
  const minAge = minAgeMinutes(env, deps.settings || loadSettings());
  const result = {
    dryRun,
    minAgeMinutes: minAge,
    deleted: 0,
    failed: 0,
    listErrors: 0,
    rateLimited: false,
    workflows: {},
  };

  outer: for (const workflow of workflows) {
    const counts = { found: 0, deleted: 0, failed: 0, kept: 0 };
    result.workflows[workflow] = counts;
    let runs;
    try {
      runs = await listCompletedRuns(token, repo, workflow, deps);
    } catch (err) {
      if (err instanceof RateLimitError) { result.rateLimited = true; break; }
      // 404: the workflow file has never run / does not exist on this repo.
      if (err.status !== 404) {
        result.listErrors++;
        counts.error = err.message;
        console.warn(`::warning::${workflow}: ${err.message}`);
      }
      continue;
    }
    counts.found = runs.length;
    const { selected } = selectRuns(runs, { now, minAgeMs: minAge * 60_000, currentRunId: env.GITHUB_RUN_ID, workflows: [workflow] });
    counts.kept = runs.length - selected.length;
    for (const run of selected) {
      if (dryRun) { counts.deleted++; continue; }
      try {
        const res = await ghFetch(token, `/repos/${repo}/actions/runs/${run.id}`, { method: 'DELETE' }, deps);
        // 404: already gone (retention, or deleted by hand).
        if (res.ok || res.status === 404) counts.deleted++;
        else counts.failed++;
      } catch (err) {
        if (err instanceof RateLimitError) { result.rateLimited = true; break outer; }
        counts.failed++;
      }
      await sleepFn(DELETE_DELAY_MS);
    }
  }

  for (const counts of Object.values(result.workflows)) {
    result.deleted += counts.deleted;
    result.failed += counts.failed;
  }
  return result;
}

// Counts only — run titles and ids of agent runs stay out of the public log.
function summarize(result) {
  const verb = result.dryRun ? 'would delete' : 'deleted';
  const lines = [`Agent run cleanup (min age ${result.minAgeMinutes}m): ${verb} ${result.deleted}, failed ${result.failed}.`];
  for (const [workflow, c] of Object.entries(result.workflows)) {
    lines.push(`  ${workflow}: ${c.found} completed, ${verb} ${c.deleted}, kept ${c.kept}, failed ${c.failed}${c.error ? ` (${c.error})` : ''}`);
  }
  if (result.rateLimited) lines.push('  Stopped early: rate limited. The rest is left for the next run.');
  return lines.join('\n');
}

async function main(env = process.env, deps = {}) {
  const result = await cleanup(env, deps);
  fs.writeFileSync(env.RUN_CLEANUP_FILE || 'run-cleanup.json', `${JSON.stringify(result, null, 2)}\n`);
  console.log(summarize(result));
  // Per-run failures are reported, not fatal; a listing failure usually means
  // a missing permission and should be noticed.
  if (result.listErrors > 0) process.exitCode = 1;
  return result;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`::error::cleanup-agent-runs failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  CLEAN_WORKFLOWS,
  KEEP_WORKFLOWS,
  DEFAULT_MIN_AGE_MINUTES,
  selectRuns,
  listCompletedRuns,
  rateLimitWaitMs,
  minAgeMinutes,
  cleanup,
  summarize,
  main,
};
