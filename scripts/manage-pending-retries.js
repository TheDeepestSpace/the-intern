// Persists pending-retries.json on a dedicated branch of the-intern-data (issue
// #112), the same git-branch-as-datastore approach manage-summaries.js uses
// for session summaries (and telegram-session.yml uses for convo.md) — except
// this branch is global (one file, one array) rather than per-issue, since the
// scheduled poller needs to see every pending entry across all
// issues/PRs/chats in a single read.
//
// This module owns only the git I/O; handle-agent-outcome.js and
// poll-pending-retries.js call it in-process with mutator functions from
// pending-retries-store.js (which is pure and independently unit tested).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { resolveDataRepoRemoteUrl, redactUrl, runWithRetryOnNotFound } = require('./data-repo-remote.js');

const BRANCH_NAME = 'pending-retries';
const FILE_NAME = 'pending-retries.json';

function runGit(cmd, options = {}) {
  const { allowFailure = false, stdio: callerStdio, ...execOptions } = options;
  try {
    // stdio defaults to inheriting stderr straight to the job log even when
    // execSync's own error is caught — without this, an expected failure
    // (e.g. `show pending-retries:...` before the branch has ever been
    // created) prints a raw `fatal: ...` line that reads as an unhandled
    // error during incident triage, even though allowFailure below handles
    // it correctly. Applied after ...execOptions so a caller-supplied stdio
    // can never re-open that leak when allowFailure is true.
    const stdio = allowFailure ? ['pipe', 'pipe', 'pipe'] : callerStdio;
    return execSync(`git ${cmd}`, { encoding: 'utf8', ...execOptions, stdio }).trim();
  } catch (err) {
    if (allowFailure) return '';
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${redactUrl(cmd)} failed: ${redactUrl(detail)}`);
  }
}

function ensureSafeDirectory(dir = process.cwd()) {
  runGit(`config --global --add safe.directory "${dir}"`, { allowFailure: true });
}

function parseEntries(raw, { branch = BRANCH_NAME, file = FILE_NAME } = {}) {
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Never fall back to [] here: updateEntries would commit that over the
    // branch and delete every queued retry.
    throw new Error(`${file} on ${branch} is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${file} on ${branch} must contain a JSON array.`);
  }
  return parsed;
}

// resolveDataRepoRemoteUrl never throws — it only ever returns a URL or null
// — so callers just need to turn a null into the one real error case they
// care about.
async function resolveRemoteUrl() {
  const remoteUrl = await resolveDataRepoRemoteUrl();
  if (!remoteUrl) {
    throw new Error('the-intern-data remote is not configured (DATA_REPO_TOKEN or DATA_REPO_REMOTE_URL)');
  }
  return remoteUrl;
}

async function readEntries(store = {}) {
  const { branch = BRANCH_NAME, file = FILE_NAME } = store;
  ensureSafeDirectory();
  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    // The poller must keep running even if the-intern-data is unreachable;
    // updateEntries (which persists a mutation) still throws on this.
    console.error(`::error::${err.message}`);
    return [];
  }

  try {
    await runWithRetryOnNotFound(remoteUrl, (url) => runGit(`fetch ${url} ${branch}:${branch}`));
  } catch (err) {
    // "couldn't find remote ref" means the branch legitimately doesn't exist
    // yet (e.g. no retry has ever been queued) — that's an empty queue, not a
    // failure worth logging. Any other fetch error (auth, network,
    // ref-update) must not fall through to reading a possibly-stale/absent
    // local branch below, so both cases return [] here.
    if (!/couldn't find remote ref/i.test(err.message)) {
      console.error(`::error::${err.message}`);
    }
    return [];
  }
  const raw = runGit(`show ${branch}:${file}`, { allowFailure: true });
  try {
    return parseEntries(raw, { branch, file });
  } catch (err) {
    // The poller must keep running even if the branch is somehow corrupt;
    // updateEntries (which can overwrite the branch) still throws on this.
    console.error(`::error::${err.message}`);
    return [];
  }
}

// Fetches the branch's current tip, applies `mutate(entries) -> { entries, ...rest }`,
// and pushes. Retries on non-fast-forward like manage-summaries.js's
// saveSummary, since the failure path (writing a new stall) and the
// scheduled poller (firing/removing entries) legitimately race on this
// branch.
//
// Runs entirely inside a temporary git worktree rather than the caller's own
// checkout: handle-agent-outcome.js calls this from the same checkout that
// later steps (rotate-codex-auth.js, manage-summaries.js) still need intact,
// and switching that checkout onto the orphan pending-retries branch (whose
// tree holds only pending-retries.json) would delete scripts/ out from under
// them.
async function updateEntries(mutate, store = {}) {
  const { branch = BRANCH_NAME, file = FILE_NAME } = store;
  ensureSafeDirectory();
  let remoteUrl = await resolveRemoteUrl();
  const maxAttempts = 3;

  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-retries-'));
  const worktreeFile = path.join(worktreeDir, file);
  const gitOpts = { cwd: worktreeDir };

  try {
    runGit(`worktree add --detach "${worktreeDir}"`);
    ensureSafeDirectory(worktreeDir);

    runGit('config user.name "the-intern-bot[bot]"', { ...gitOpts, allowFailure: true });
    runGit('config user.email "308992161+the-intern-bot[bot]@users.noreply.github.com"', { ...gitOpts, allowFailure: true });

    let result;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        runGit('checkout --detach', { ...gitOpts, allowFailure: true });
        runGit(`branch -D ${branch}`, { ...gitOpts, allowFailure: true });
      }
      try {
        await runWithRetryOnNotFound(remoteUrl, (url) => {
          remoteUrl = url;
          return runGit(`fetch ${url} ${branch}:${branch}`, { ...gitOpts, stdio: ['pipe', 'pipe', 'pipe'] });
        });
      } catch {
        // Tolerated the same as allowFailure: true previously did — the
        // branch may legitimately not exist yet (first-ever write); checkout
        // below falls back to creating the orphan branch in that case.
      }

      try {
        runGit(`checkout ${branch}`, gitOpts);
      } catch {
        runGit(`checkout --orphan ${branch}`, gitOpts);
        runGit('rm -rf .', { ...gitOpts, allowFailure: true });
      }

      const raw = fs.existsSync(worktreeFile) ? fs.readFileSync(worktreeFile, 'utf8') : '';
      const entries = parseEntries(raw, { branch, file });

      const { entries: nextEntries, ...rest } = mutate(entries);
      result = rest;

      // No-op mutation (e.g. resolving a key that was never queued) — skip
      // creating a commit (and, on a first-ever call, skip creating the branch
      // at all) rather than comparing git status after the fact, since an
      // orphan checkout has no prior committed content to diff against.
      if (JSON.stringify(nextEntries) === JSON.stringify(entries)) return result;

      fs.writeFileSync(worktreeFile, `${JSON.stringify(nextEntries, null, 2)}\n`, 'utf8');
      runGit(`add ${file}`, gitOpts);
      runGit(`commit -m "pending-retries: update ${new Date().toISOString()}"`, gitOpts);

      try {
        await runWithRetryOnNotFound(remoteUrl, (url) => {
          remoteUrl = url;
          return runGit(`push ${url} ${branch}`, gitOpts);
        });
        return result;
      } catch (err) {
        const isRejected = /non-fast-forward|fetch first/i.test(err.message);
        if (isRejected && attempt < maxAttempts) {
          console.warn(`Push to ${branch} was rejected (attempt ${attempt}/${maxAttempts}), retrying: ${err.message}`);
          continue;
        }
        throw err;
      }
    }
    return result;
  } finally {
    runGit(`worktree remove --force "${worktreeDir}"`, { allowFailure: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}

// Builds the replayable dispatch payload from the triggering GitHub Actions
// event itself, rather than requiring the caller to hand-reconstruct
// target_repo/comment_body/client_payload fields — this stays correct even
// as parse-trigger.js/parse-telegram-trigger.js's field set evolves, since
// the poller replays the original event verbatim.
function buildDispatchPayload({ eventName, eventPath, workflowFile, ref }) {
  let raw = {};
  if (eventPath && fs.existsSync(eventPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    } catch (err) {
      // Returning null lets the caller fall back to the generic failure
      // notification instead of throwing out of handle-agent-outcome.js's
      // main() before that notification is sent.
      console.error(`Could not read the triggering event payload: ${err.message}`);
      return null;
    }
  }
  if (eventName === 'workflow_dispatch') {
    if (!workflowFile) return null;
    return { type: 'workflow_dispatch', workflow: workflowFile, ref: ref || 'main', inputs: raw.inputs || {} };
  }
  if (eventName === 'repository_dispatch') {
    const eventType = raw.action || raw.event_type || '';
    if (!eventType) return null;
    return { type: 'repository_dispatch', eventType, clientPayload: raw.client_payload || {} };
  }
  return null;
}

module.exports = { readEntries, updateEntries, buildDispatchPayload, BRANCH_NAME, FILE_NAME };
