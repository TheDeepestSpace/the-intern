#!/usr/bin/env node
// Mergeability watcher (issue #419). GitHub computes a PR's `mergeable`
// lazily, often well past the worker's ~1 s poll after a default-branch push.
// The worker hands each bot-authored PR still unknown after its poll to
// .github/workflows/mergeability-watch.yml (one `mergeability_watch`
// repository_dispatch per PR), which runs this script:
//
//   poll GET /repos/{repo}/pulls/{n} every MERGEABLE_WATCH_INTERVAL_SECONDS
//   (default 30) for up to MERGEABLE_WATCH_TIMEOUT_SECONDS (default 600):
//     - settled, not dirty            → exit quietly
//     - dirty                         → one `merge_conflict` dispatch (same
//                                       payload as the nightly crawl), exit
//     - closed/merged, head or base
//       changed, base branch moved on → exit (a newer push owns it)
//     - mergeable:false at timeout    → dispatch as above (GitHub's
//       (state never reached dirty)     settled conflict signal)
//     - still unknown at timeout      → log, leave it to the nightly crawl
//
// Trusted script, no LLM, never checks out PR code: GitHub API calls only.
// The PR token is minted for the one target repo, read-only. Inputs come from
// the dispatch payload and are validated before use; the repo must be one the
// App is installed on and that an agentic.yaml merge_conflict agent accepts
// (pre-routed here; dispatcher.yml re-routes authoritatively).
//
// The Actions log is public: nothing here prints the repo name (it is also
// registered as a mask), only the opaque watch key and PR number.
'use strict';
const crypto = require('node:crypto');
const { getInstallationToken, getPrivateKey, mintAppJwt } = require('./mint-installation-token.js');
const { DATA_REPO } = require('./data-repo-remote.js');
const store = require('./nightly-crawl-store.js');
const { updateState: updateStateImpl } = require('./manage-nightly-crawl-state.js');
const { mergeConflictRaw, sendMergeConflict } = require('./lib/merge-conflict-dispatch.js');

const GH_API = 'https://api.github.com';
const DEFAULT_INTERVAL_SECONDS = 30;
const DEFAULT_TIMEOUT_SECONDS = 600;
// Keeps the loop inside the workflow's timeout-minutes (30).
const MAX_TIMEOUT_SECONDS = 25 * 60;
const FETCH_TIMEOUT_MS = 30_000;
const PR_TOKEN_PERMISSIONS = { pull_requests: 'read', contents: 'read', metadata: 'read' };

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const PR_RE = /^[1-9][0-9]{0,9}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
// Git ref syntax (git check-ref-format), minus control chars; not ASCII-only.
const REF_RE = /^(?!.*\.\.)(?!.*@\{)(?!\/)(?!.*\/\/)(?!.*\/$)(?!.*\.$)(?!.*\.lock(?:\/|$))(?!.*(?:^|\/)\.)(?!@$)[^\x00-\x20\x7f~^:?*\[\\]{1,255}$/u;

// Stable opaque id for (repo, PR): the workflow's concurrency group, and the
// label used in the public log instead of the repo name. The worker computes
// the same value (worker/src/index.js watchKey).
function watchKey(repo, number) {
  return crypto.createHash('sha256').update(`${repo.toLowerCase()}#${number}`).digest('hex').slice(0, 16);
}

function positiveInt(raw, fallback) {
  const s = String(raw ?? '').trim();
  if (!/^[0-9]+$/.test(s)) return fallback;
  const n = Number(s);
  return n > 0 ? n : fallback;
}

function parseConfig(env) {
  const intervalSeconds = positiveInt(env.MERGEABLE_WATCH_INTERVAL_SECONDS, DEFAULT_INTERVAL_SECONDS);
  const timeoutSeconds = Math.min(positiveInt(env.MERGEABLE_WATCH_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS), MAX_TIMEOUT_SECONDS);
  return { intervalMs: intervalSeconds * 1000, timeoutMs: timeoutSeconds * 1000 };
}

// Throws on anything malformed; the optional fields are dropped when empty.
function parseInput(env) {
  const repo = String(env.WATCH_REPO || '').trim();
  const pr = String(env.WATCH_PR || '').trim();
  if (!REPO_RE.test(repo) || repo.split('/')[1].startsWith('.')) throw new Error('invalid repo in mergeability_watch payload');
  if (!PR_RE.test(pr)) throw new Error('invalid PR number in mergeability_watch payload');
  const opt = (name, re) => {
    const v = String(env[name] || '').trim();
    if (!v) return null;
    if (!re.test(v)) throw new Error(`invalid ${name} in mergeability_watch payload`);
    return v;
  };
  return {
    repo,
    number: Number(pr),
    headSha: opt('WATCH_HEAD_SHA', SHA_RE),
    baseRef: opt('WATCH_BASE_REF', REF_RE),
    baseSha: opt('WATCH_BASE_SHA', SHA_RE),
  };
}

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'the-intern-bot-mergeability-watch',
  };
}

// Returns { status, body } without throwing on HTTP errors; error text never
// includes the URL (it names the repo).
async function ghGet(token, url, fetchImpl) {
  const res = await fetchImpl(`${GH_API}${url}`, { headers: ghHeaders(token), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) return { status: res.status, body: null };
  return { status: res.status, body: await res.json() };
}

// One poll's verdict for the PR, against what the watch was started for.
function classify(pr, expected) {
  if (pr.state !== 'open' || pr.merged) return 'closed';
  if (expected.headSha && pr.head?.sha && pr.head.sha.toLowerCase() !== expected.headSha.toLowerCase()) return 'head_changed';
  if (expected.baseRef && pr.base?.ref && pr.base.ref !== expected.baseRef) return 'base_changed';
  if (pr.mergeable_state === 'dirty') return 'dirty';
  // mergeable_state can settle before mergeable does (and vice versa); a
  // `false` that hasn't reached `dirty` yet is waited on for the detailed
  // state, and dispatched anyway at the deadline (see watch()).
  if (pr.mergeable === null || pr.mergeable === undefined || pr.mergeable === false) return 'pending';
  if (!pr.mergeable_state || pr.mergeable_state === 'unknown') return 'pending';
  return 'clean';
}

// True when agentic.yaml routes this merge_conflict event to an agent, so a
// repo or author no agent accepts never costs a failed dispatcher run.
function routes(raw, loadSpec) {
  const { loadSpecFile, route, resolveAgent, eventFromSystem } = require('./lib/agentic-yaml');
  const spec = (loadSpec || loadSpecFile)();
  const hit = route(spec, eventFromSystem('merge_conflict', raw));
  if (!hit) return { ok: false, reason: 'no merge_conflict agent accepts this PR' };
  let resolved;
  try {
    resolved = resolveAgent(spec, hit.name, hit.match);
  } catch {
    // The message names the repo; the outcome alone is enough here.
    return { ok: false, reason: `agent ${hit.name} refused the PR (e.g. owner not allowlisted)` };
  }
  return { ok: true, agent: hit.name };
}

// Audience of the Actions OIDC token the worker's POST /runs accepts
// (worker/src/oidc.js RUNS_AUDIENCE).
const RUNS_AUDIENCE = 'the-intern-runs';

// Requests an Actions OIDC token (needs `id-token: write`). Throws when the
// runner offers none or the request fails. The token is never logged.
async function oidcToken(env, fetchImpl) {
  const reqUrl = String(env.ACTIONS_ID_TOKEN_REQUEST_URL || '').trim();
  const reqToken = String(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || '').trim();
  if (!reqUrl || !reqToken) throw new Error('OIDC token unavailable (id-token: write missing?)');
  const url = new URL(reqUrl);
  url.searchParams.set('audience', RUNS_AUDIENCE);
  const res = await fetchImpl(url.toString(), {
    headers: { Authorization: `Bearer ${reqToken}`, Accept: 'application/json', 'User-Agent': 'the-intern-bot-mergeability-watch' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OIDC token request failed (${res.status})`);
  const value = (await res.json())?.value;
  if (typeof value !== 'string' || !value) throw new Error('OIDC token request returned no token');
  return value;
}

// The worker's POST /runs lives on the host of the App's webhook URL (the
// webhook points straight at the worker), so nothing extra is configured.
// `appJwt` must be fresh: a watch can outlast an App JWT's 10 minutes.
async function runsEndpoint(appJwt, fetchImpl) {
  const res = await ghGet(appJwt, '/app/hook/config', fetchImpl);
  if (!res.body) throw new Error(`App webhook config read failed (${res.status})`);
  let url;
  try {
    url = new URL('/runs', res.body.url);
  } catch {
    throw new Error('App webhook URL missing or invalid');
  }
  if (url.protocol !== 'https:') throw new Error('App webhook URL is not https');
  return url.toString();
}

// Call to the worker's POST /runs (worker/src/index.js handleRunReservation),
// authenticated with an Actions OIDC token. Throws when there is no token or
// on a non-2xx answer. Error text never includes the body (it names the repo)
// or the token.
async function reserveRun({ env, url, op, raw, fetchImpl, now }) {
  const jwt = await oidcToken(env, fetchImpl);
  const body = JSON.stringify({ op, ts: now(), event_type: 'merge_conflict', raw });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}`, 'User-Agent': 'the-intern-bot-mergeability-watch' },
    body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`run ${op} failed (${res.status})`);
  return res.json();
}

async function watch(env = process.env, deps = {}) {
  const {
    fetchImpl = fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    mintAppJwt: mintAppJwtFn = mintAppJwt,
    getInstallationToken: getTokenFn = getInstallationToken,
    loadSpec,
    updateState = updateStateImpl,
    log = console.log,
  } = deps;

  const input = parseInput(env);
  for (const secret of [input.repo, ...input.repo.split('/')]) log(`::add-mask::${secret}`);
  const key = watchKey(input.repo, input.number);
  const label = `watch ${key} (#${input.number})`;
  const done = (outcome, extra = {}) => {
    log(`${label}: ${outcome}${extra.reason ? ` — ${extra.reason}` : ''}`);
    return { outcome, ...extra };
  };

  // The key is the workflow's concurrency group: a mismatch would let this
  // run dodge supersession by a newer watcher for the same PR.
  if (String(env.WATCH_KEY || '').trim() !== key) return done('rejected', { reason: 'watch_key does not match repo/PR' });
  const dispatchRepo = env.GITHUB_REPOSITORY || 'TheDeepestSpace/the-intern';
  const dataRepos = new Set([DATA_REPO, env.DATA_REPO || ''].map((r) => r.toLowerCase()));
  if (dataRepos.has(input.repo.toLowerCase())) return done('rejected', { reason: 'the data repo is not a watch target' });

  // Installed-repo check: the App's own view, not the payload's installation id.
  const appJwt = mintAppJwtFn(env.APP_ID, getPrivateKey(env));
  const inst = await ghGet(appJwt, `/repos/${input.repo}/installation`, fetchImpl);
  if (!inst.body?.id) return done('rejected', { reason: `App is not installed on the repo (${inst.status})` });
  const installationId = inst.body.id;

  const token = await getTokenFn({
    appId: env.APP_ID,
    privateKey: getPrivateKey(env),
    installationId,
    targetRepo: input.repo,
    scopeToRepo: true,
    permissions: PR_TOKEN_PERMISSIONS,
  });

  const { intervalMs, timeoutMs } = parseConfig(env);
  const deadline = now() + timeoutMs;
  const expected = { headSha: input.headSha, baseRef: input.baseRef };
  let polls = 0;
  for (;;) {
    const res = await ghGet(token, `/repos/${input.repo}/pulls/${input.number}`, fetchImpl);
    polls++;
    let fresh = null;
    if (res.status === 404) return done('closed', { reason: 'PR not found', polls });
    if (res.body) {
      const pr = res.body;
      // A watch without a head sha pins whatever head it first sees.
      if (!expected.headSha && pr.head?.sha) expected.headSha = pr.head.sha;
      if (!expected.baseRef && pr.base?.ref) expected.baseRef = pr.base.ref;
      const verdict = classify(pr, expected);
      if (verdict === 'pending') fresh = pr;
      if (verdict === 'dirty') return dispatchConflict(pr, polls);
      if (verdict !== 'pending') return done(verdict, { polls, mergeable_state: pr.mergeable_state ?? null });
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      // `mergeable: false` is a completed result (the nightly crawl treats it
      // as conflicting too): don't let a state stuck at `unknown` drop it.
      // Only a fresh read from this final poll counts, never a stale one.
      if (fresh?.mergeable === false) return dispatchConflict(fresh, polls);
      return done('timeout', { reason: 'mergeability still unknown; left to the nightly crawl', polls });
    }
    await sleep(Math.min(intervalMs, remaining));
  }

  async function dispatchConflict(pr, polls) {
    // A newer push to the base branch re-ran the worker for this PR (it either
    // dispatched, handed it to a newer watcher, or hit a gate): stand down so
    // the same head never gets two fixer runs.
    if (input.baseSha && expected.baseRef) {
      const ref = await ghGet(token, `/repos/${input.repo}/git/ref/heads/${expected.baseRef.split('/').map(encodeURIComponent).join('/')}`, fetchImpl);
      const tip = ref.body?.object?.sha;
      // Fail closed: without the current tip we can't rule out a newer watch.
      if (!tip) return done('base_check_failed', { reason: 'could not read the base branch tip; left to the nightly crawl', polls });
      if (tip.toLowerCase() !== input.baseSha.toLowerCase()) {
        return done('superseded', { reason: 'base branch moved on since the push', polls });
      }
    }
    const defaultBranch = pr.base?.repo?.default_branch || expected.baseRef;
    const raw = mergeConflictRaw(input.repo, pr, installationId, defaultBranch, { mergeability_watch: true });
    const routed = routes(raw, loadSpec);
    if (!routed.ok) return done('not_routed', { reason: routed.reason, polls });
    // Shared with the nightly crawl: its conflict-dispatch dedupe, keyed on
    // the PR's head (and base) sha, reserved in the state before sending so an
    // overlapping nightly run sees it.
    const at = now();
    const prKey = store.prKey(input.repo, input.number);
    const identity = { headSha: pr.head?.sha || expected.headSha || null, baseSha: pr.base?.sha || input.baseSha || null };
    const reservedAt = new Date(at).toISOString();
    let previous;
    let dedupe = null;
    await updateState((state) => {
      previous = state.conflicts?.[prKey];
      dedupe = store.shouldDispatchConflictFix({ key: prKey, state, now: at, ...identity });
      if (!dedupe.dispatch) return { state };
      return { state: store.markConflictDispatched(state, prKey, at, identity) };
    });
    if (!dedupe.dispatch) return done('already_dispatched', { reason: dedupe.reason, polls });
    const releaseDedupe = () => updateState((state) => {
      // Only undo our own reservation: a newer record from the nightly crawl
      // (different head/base) must survive.
      const cur = state.conflicts?.[prKey];
      if (!cur || cur.dispatchedAt !== reservedAt) return { state };
      const conflicts = { ...state.conflicts };
      if (previous) conflicts[prKey] = previous;
      else delete conflicts[prKey];
      return { state: { ...state, conflicts } };
    }).catch(() => {});

    // agentic.yaml max_runs_per_hour: one counter shared with the worker's own
    // dispatches (worker POST /runs, KV). Fails closed: no answer, no send.
    let url;
    let slot;
    try {
      url = await runsEndpoint(mintAppJwtFn(env.APP_ID, getPrivateKey(env)), fetchImpl);
      slot = await reserveRun({ env, url, op: 'reserve', raw, fetchImpl, now });
    } catch (err) {
      await releaseDedupe();
      return done('rate_limit_unavailable', { reason: `${String(err.message).split('\n')[0]}; left to the nightly crawl`, polls });
    }
    if (!slot.allowed) {
      await releaseDedupe();
      return done('rate_limited', { reason: `agent ${slot.agent ?? routed.agent}: ${slot.reason || 'max_runs_per_hour reached'}`, polls });
    }
    try {
      await sendMergeConflict({ token: env.GH_TOKEN || env.GITHUB_TOKEN, dispatchRepo, raw, fetchImpl });
    } catch (err) {
      // Release both reservations so the nightly crawl can still cover the PR.
      await releaseDedupe();
      await reserveRun({ env, url, op: 'release', raw, fetchImpl, now }).catch(() => {});
      throw err;
    }
    return done('dispatched', { reason: `merge_conflict for agent ${routed.agent}`, polls, raw });
  }
}

if (require.main === module) {
  watch().catch((err) => {
    // Error text can carry API paths; keep only the message's first line.
    console.error(`::error::mergeability-watch failed: ${String(err.message).split('\n')[0]}`);
    process.exitCode = 1;
  });
}

module.exports = { watch, watchKey, RUNS_AUDIENCE, parseConfig, parseInput, classify, DEFAULT_INTERVAL_SECONDS, DEFAULT_TIMEOUT_SECONDS };
