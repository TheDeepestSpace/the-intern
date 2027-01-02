import { describe, it, expect, vi } from 'vitest';
import { emptyState } from '../nightly-crawl-store.js';
import { watch, watchKey, parseConfig, parseInput, classify } from '../mergeability-watch.js';

const API = 'https://api.github.com';
const REPO = 'TheDeepestSpace/widgets';
const HEAD = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const BOT = 'the-intern-bot[bot]';
const WEBHOOK_URL = 'https://worker.test/webhook';
const RUNS_ENDPOINT = 'https://worker.test/runs';
const OIDC_REQUEST_URL = 'https://oidc.test/token?api-version=2.0';
const OIDC_REQUEST_TOKEN = 'oidc-request-token';
const OIDC_JWT = 'oidc.jwt.value';

function pr(overrides = {}) {
  return {
    number: 7,
    state: 'open',
    merged: false,
    title: 'Bot PR',
    html_url: `https://github.com/${REPO}/pull/7`,
    user: { login: BOT },
    head: { ref: 'fix/thing', sha: HEAD },
    base: { ref: 'main', repo: { default_branch: 'main' } },
    mergeable: null,
    mergeable_state: 'unknown',
    ...overrides,
  };
}

// polls: the PR bodies returned by successive GET /pulls/7 calls (the last
// one repeats). Other routes are fixed.
// The worker's POST /runs is faked too: `runs` is its shared per-hour count,
// `runsLimit` the agent's cap (null = no limit), `runsStatus` forces an error.
function fakeGitHub({ polls = [pr()], installation = { status: 200, body: { id: 99 } }, baseTip = BASE_SHA, dispatchStatus = 204, runs = { count: 0 }, runsLimit = null, runsStatus = 200, oidcStatus = 200, hook = { status: 200, body: { url: WEBHOOK_URL } } } = {}) {
  const calls = [];
  const runCalls = [];
  const oidcCalls = [];
  let pollIndex = 0;
  const respond = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body ?? {}),
  });
  const fetchImpl = vi.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (url.startsWith('https://oidc.test/')) {
      oidcCalls.push({ url: new URL(url), auth: opts.headers?.Authorization });
      return oidcStatus === 200 ? respond(200, { value: OIDC_JWT }) : respond(oidcStatus, null);
    }
    if (url === RUNS_ENDPOINT) {
      const req = JSON.parse(opts.body);
      runCalls.push({ ...req, signed: opts.headers.Authorization === `Bearer ${OIDC_JWT}` });
      if (runsStatus !== 200) return respond(runsStatus, null);
      if (req.op === 'release') { runs.count = Math.max(0, runs.count - 1); return respond(200, { released: true }); }
      if (runsLimit && runs.count >= runsLimit) return respond(200, { allowed: false, agent: 'fixer', reason: 'rate limit (max_runs_per_hour)' });
      runs.count++;
      return respond(200, { allowed: true, agent: 'fixer' });
    }
    const rel = url.slice(API.length);
    calls.push({ method, rel, body: opts.body ? JSON.parse(opts.body) : undefined, auth: opts.headers?.Authorization });
    if (method === 'GET' && rel === '/app/hook/config') return respond(hook.status, hook.body);
    if (method === 'GET' && rel === `/repos/${REPO}/installation`) return respond(installation.status, installation.body);
    if (method === 'GET' && rel === `/repos/${REPO}/pulls/7`) {
      const next = polls[Math.min(pollIndex++, polls.length - 1)];
      return next.status ? respond(next.status, null) : respond(200, next);
    }
    if (method === 'GET' && rel === `/repos/${REPO}/git/ref/heads/main`) return respond(200, { object: { sha: baseTip } });
    if (method === 'POST' && rel === '/repos/TheDeepestSpace/the-intern/dispatches') return respond(dispatchStatus, null);
    return respond(404, { message: `no fake route for ${method} ${rel}` });
  });
  return { fetchImpl, calls, runCalls, oidcCalls, runs };
}

function env(overrides = {}) {
  return {
    APP_ID: '1',
    APP_PRIVATE_KEY: 'fake-key',
    GH_TOKEN: 'actions-token',
    GITHUB_REPOSITORY: 'TheDeepestSpace/the-intern',
    WATCH_REPO: REPO,
    WATCH_PR: '7',
    WATCH_KEY: watchKey(REPO, 7),
    WATCH_HEAD_SHA: HEAD,
    WATCH_BASE_REF: 'main',
    WATCH_BASE_SHA: BASE_SHA,
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_REQUEST_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_REQUEST_TOKEN,
    ...overrides,
  };
}

// Fake clock advanced by sleep(), so the timeout is exercised without waiting.
function deps(gh, extra = {}) {
  let t = 0;
  const sleeps = [];
  const getInstallationToken = vi.fn(async () => 'pr-token');
  // In-memory stand-in for the nightly-crawl state branch.
  const mem = { state: extra.initialState || emptyState() };
  const updateState = async (mutate) => { const r = mutate(mem.state); mem.state = r.state; return r; };
  delete extra.initialState;
  return {
    sleeps,
    mem,
    getInstallationToken,
    d: {
      fetchImpl: gh.fetchImpl,
      now: () => t,
      sleep: async (ms) => { sleeps.push(ms); t += ms; },
      mintAppJwt: () => 'app-jwt',
      getInstallationToken,
      updateState,
      log: () => {},
      ...extra,
    },
  };
}

const dispatches = (calls) => calls.filter((c) => c.method === 'POST' && c.rel.endsWith('/dispatches'));
const pollCount = (calls) => calls.filter((c) => c.rel === `/repos/${REPO}/pulls/7`).length;

describe('mergeability-watch', () => {
  it('exits quietly once the PR settles clean', async () => {
    const gh = fakeGitHub({ polls: [pr(), pr(), pr({ mergeable: true, mergeable_state: 'clean' })] });
    const { d, sleeps } = deps(gh);
    const res = await watch(env(), d);
    expect(res.outcome).toBe('clean');
    expect(pollCount(gh.calls)).toBe(3);
    expect(sleeps).toEqual([30_000, 30_000]);
    expect(dispatches(gh.calls)).toEqual([]);
  });

  it('treats blocked/unstable/behind as settled, not dirty', async () => {
    for (const state of ['blocked', 'unstable', 'behind']) {
      const gh = fakeGitHub({ polls: [pr({ mergeable: true, mergeable_state: state })] });
      const res = await watch(env(), deps(gh).d);
      expect(res.outcome).toBe('clean');
      expect(dispatches(gh.calls)).toEqual([]);
    }
  });

  it('sends exactly one merge_conflict dispatch with the nightly-crawl payload shape when it turns dirty', async () => {
    const gh = fakeGitHub({ polls: [pr(), pr({ mergeable: false, mergeable_state: 'dirty' })] });
    const { d, getInstallationToken } = deps(gh);
    const res = await watch(env(), d);
    expect(res.outcome).toBe('dispatched');
    const sent = dispatches(gh.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].auth).toBe('Bearer actions-token');
    expect(sent[0].body).toEqual({
      event_type: 'merge_conflict',
      client_payload: {
        raw: {
          repository: { full_name: REPO, name: 'widgets', owner: { login: 'TheDeepestSpace' }, default_branch: 'main' },
          pull_request: {
            number: 7,
            title: 'Bot PR',
            html_url: `https://github.com/${REPO}/pull/7`,
            user: { login: BOT },
            head: { ref: 'fix/thing', sha: HEAD },
            base: { ref: 'main' },
            mergeable_state: 'dirty',
          },
          installation: { id: 99 },
          mergeability_watch: true,
          merge_conflict: { mergeable_state: 'dirty', base_ref: 'main' },
        },
      },
    });
    // Token: the App's installation for the repo (not the payload's), one repo, read-only.
    expect(getInstallationToken).toHaveBeenCalledWith(expect.objectContaining({
      installationId: 99,
      targetRepo: REPO,
      scopeToRepo: true,
      permissions: { pull_requests: 'read', contents: 'read', metadata: 'read' },
    }));
  });

  it('keeps polling while mergeable is false but the state has not reached dirty', async () => {
    const gh = fakeGitHub({ polls: [pr({ mergeable: false, mergeable_state: 'unknown' }), pr({ mergeable: false, mergeable_state: 'dirty' })] });
    const res = await watch(env(), deps(gh).d);
    expect(res.outcome).toBe('dispatched');
    expect(pollCount(gh.calls)).toBe(2);
  });

  it('dispatches at the deadline when mergeable stays false with an unknown state', async () => {
    const gh = fakeGitHub({ polls: [pr({ mergeable: false, mergeable_state: 'unknown' })] });
    const res = await watch(env(), deps(gh).d);
    expect(res.outcome).toBe('dispatched');
    expect(pollCount(gh.calls)).toBe(21);
    const sent = dispatches(gh.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].body.client_payload.raw.pull_request.mergeable_state).toBe('dirty');
    expect(sent[0].body.client_payload.raw.merge_conflict.mergeable_state).toBe('dirty');
  });

  it('gives up at the timeout without dispatching', async () => {
    const gh = fakeGitHub({ polls: [pr()] });
    const { d, sleeps } = deps(gh);
    const res = await watch(env(), d);
    expect(res.outcome).toBe('timeout');
    // 600 s / 30 s: polls at t=0..600 inclusive.
    expect(pollCount(gh.calls)).toBe(21);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(dispatches(gh.calls)).toEqual([]);
  });

  it('respects interval/timeout overrides', async () => {
    const gh = fakeGitHub({ polls: [pr()] });
    const { d, sleeps } = deps(gh);
    const res = await watch(env({ MERGEABLE_WATCH_INTERVAL_SECONDS: '10', MERGEABLE_WATCH_TIMEOUT_SECONDS: '45' }), d);
    expect(res.outcome).toBe('timeout');
    expect(sleeps).toEqual([10_000, 10_000, 10_000, 10_000, 5_000]);
    expect(pollCount(gh.calls)).toBe(6);
  });

  it('exits on a closed or merged PR', async () => {
    for (const closed of [pr({ state: 'closed' }), pr({ state: 'closed', merged: true }), { status: 404 }]) {
      const gh = fakeGitHub({ polls: [closed] });
      const res = await watch(env(), deps(gh).d);
      expect(res.outcome).toBe('closed');
      expect(dispatches(gh.calls)).toEqual([]);
    }
  });

  it('exits when the head or base changes mid-watch', async () => {
    let gh = fakeGitHub({ polls: [pr(), pr({ head: { ref: 'fix/thing', sha: 'c'.repeat(40) }, mergeable: false, mergeable_state: 'dirty' })] });
    expect((await watch(env(), deps(gh).d)).outcome).toBe('head_changed');
    expect(dispatches(gh.calls)).toEqual([]);

    gh = fakeGitHub({ polls: [pr({ base: { ref: 'develop' }, mergeable: false, mergeable_state: 'dirty' })] });
    expect((await watch(env(), deps(gh).d)).outcome).toBe('base_changed');
    expect(dispatches(gh.calls)).toEqual([]);
  });

  it('stands down when the base branch moved on since the push (a newer push owns the PR)', async () => {
    const gh = fakeGitHub({ polls: [pr({ mergeable: false, mergeable_state: 'dirty' })], baseTip: 'd'.repeat(40) });
    const res = await watch(env(), deps(gh).d);
    expect(res.outcome).toBe('superseded');
    expect(dispatches(gh.calls)).toEqual([]);
  });

  it('does not dispatch when no merge_conflict agent accepts the PR', async () => {
    const gh = fakeGitHub({ polls: [pr({ user: { login: 'someone-else' }, mergeable: false, mergeable_state: 'dirty' })] });
    const res = await watch(env(), deps(gh).d);
    expect(res.outcome).toBe('not_routed');
    expect(dispatches(gh.calls)).toEqual([]);
  });

  it('rejects a repo the App is not installed on', async () => {
    const gh = fakeGitHub({ installation: { status: 404, body: null } });
    const { d, getInstallationToken } = deps(gh);
    const res = await watch(env(), d);
    expect(res.outcome).toBe('rejected');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(pollCount(gh.calls)).toBe(0);
  });

  it('rejects a watch_key that does not match the repo/PR', async () => {
    const gh = fakeGitHub();
    const res = await watch(env({ WATCH_KEY: watchKey(REPO, 8) }), deps(gh).d);
    expect(res.outcome).toBe('rejected');
    expect(gh.calls).toEqual([]);
  });

  it('rejects the data repo', async () => {
    const gh = fakeGitHub();
    const repo = 'TheDeepestSpace/the-intern-data';
    const res = await watch(env({ WATCH_REPO: repo, WATCH_KEY: watchKey(repo, 7) }), deps(gh).d);
    expect(res.outcome).toBe('rejected');
    expect(gh.calls).toEqual([]);
  });

  it('masks the repo name and never logs it', async () => {
    const lines = [];
    const gh = fakeGitHub({ polls: [pr({ mergeable: false, mergeable_state: 'dirty' })] });
    await watch(env(), deps(gh, { log: (l) => lines.push(l) }).d);
    expect(lines.slice(0, 3)).toEqual([`::add-mask::${REPO}`, '::add-mask::TheDeepestSpace', '::add-mask::widgets']);
    expect(lines.slice(3).join('\n')).not.toContain('widgets');
  });
});

describe('parseInput', () => {
  it('validates repo, PR number and optional shas/ref', () => {
    expect(parseInput(env())).toEqual({ repo: REPO, number: 7, headSha: HEAD, baseRef: 'main', baseSha: BASE_SHA });
    expect(parseInput({ WATCH_REPO: REPO, WATCH_PR: '12' })).toEqual({ repo: REPO, number: 12, headSha: null, baseRef: null, baseSha: null });
    for (const bad of [
      { WATCH_REPO: 'acme', WATCH_PR: '7' },
      { WATCH_REPO: 'acme/w; rm -rf /', WATCH_PR: '7' },
      { WATCH_REPO: 'acme/..', WATCH_PR: '7' },
      { WATCH_REPO: '../x/y', WATCH_PR: '7' },
      { WATCH_REPO: REPO, WATCH_PR: '7abc' },
      { WATCH_REPO: REPO, WATCH_PR: '0' },
      { WATCH_REPO: REPO, WATCH_PR: '' },
      { WATCH_REPO: REPO, WATCH_PR: '7', WATCH_HEAD_SHA: 'nothex' },
      { WATCH_REPO: REPO, WATCH_PR: '7', WATCH_BASE_REF: 'a/../b' },
      { WATCH_REPO: `${REPO}\n::stop-commands::x`, WATCH_PR: '7' },
    ]) {
      expect(() => parseInput(bad)).toThrow();
    }
  });
});

describe('parseConfig', () => {
  it('defaults to 30 s x 600 s, accepts overrides, ignores junk and caps the timeout', () => {
    expect(parseConfig({})).toEqual({ intervalMs: 30_000, timeoutMs: 600_000 });
    expect(parseConfig({ MERGEABLE_WATCH_INTERVAL_SECONDS: '15', MERGEABLE_WATCH_TIMEOUT_SECONDS: '120' })).toEqual({ intervalMs: 15_000, timeoutMs: 120_000 });
    expect(parseConfig({ MERGEABLE_WATCH_INTERVAL_SECONDS: '-1', MERGEABLE_WATCH_TIMEOUT_SECONDS: 'abc' })).toEqual({ intervalMs: 30_000, timeoutMs: 600_000 });
    expect(parseConfig({ MERGEABLE_WATCH_TIMEOUT_SECONDS: '99999' }).timeoutMs).toBe(25 * 60 * 1000);
  });
});

describe('classify', () => {
  it('maps PR states to verdicts', () => {
    const expected = { headSha: HEAD, baseRef: 'main' };
    expect(classify(pr(), expected)).toBe('pending');
    expect(classify(pr({ mergeable: true, mergeable_state: 'unknown' }), expected)).toBe('pending');
    expect(classify(pr({ mergeable: true, mergeable_state: 'clean' }), expected)).toBe('clean');
    expect(classify(pr({ mergeable: false, mergeable_state: 'dirty' }), expected)).toBe('dirty');
    expect(classify(pr({ state: 'closed' }), expected)).toBe('closed');
  });
});

describe('routing gate', () => {
  it('does not dispatch for an owner outside the agentic.yaml allowlist', async () => {
    const repo = 'acme/widgets';
    const gh = fakeGitHub({ polls: [pr({ mergeable: false, mergeable_state: 'dirty' })] });
    // Re-point the fake routes at the other repo.
    const fetchImpl = (url, opts) => gh.fetchImpl(url.replace(`/repos/${repo}/`, `/repos/${REPO}/`), opts);
    const res = await watch(env({ WATCH_REPO: repo, WATCH_KEY: watchKey(repo, 7) }), deps({ fetchImpl }).d);
    expect(res.outcome).toBe('not_routed');
    expect(dispatches(gh.calls)).toEqual([]);
  });
});

describe('shared dedupe and hourly cap', () => {
  const dirty = (opts = {}) => fakeGitHub({ polls: [pr({ mergeable: false, mergeable_state: 'dirty', base: { ref: 'main', sha: BASE_SHA, repo: { default_branch: 'main' } } })], ...opts });

  it('records the dispatched head/base in the nightly-crawl state and counts one shared run', async () => {
    const gh = dirty();
    const { d, mem } = deps(gh);
    expect((await watch(env(), d)).outcome).toBe('dispatched');
    expect(mem.state.conflicts[`${REPO}#7`]).toEqual({ dispatchedAt: new Date(0).toISOString(), headSha: HEAD, baseSha: BASE_SHA });
    expect(gh.runCalls).toEqual([expect.objectContaining({ op: 'reserve', event_type: 'merge_conflict', signed: true })]);
    expect(gh.runCalls[0].raw.pull_request.head.sha).toBe(HEAD);
    expect(gh.runs.count).toBe(1);
  });

  it('stands down when the nightly crawl already dispatched this head', async () => {
    const state = emptyState();
    state.conflicts[`${REPO}#7`] = { dispatchedAt: new Date(0).toISOString(), headSha: HEAD };
    const gh = dirty();
    const { d } = deps(gh, { initialState: state });
    d.now = () => 1000;
    expect((await watch(env(), d)).outcome).toBe('already_dispatched');
    expect(dispatches(gh.calls)).toEqual([]);
    expect(gh.runCalls).toEqual([]);
  });

  it('treats a legacy entry without a sha as the same head', async () => {
    const state = emptyState();
    state.conflicts[`${REPO}#7`] = { dispatchedAt: new Date(0).toISOString() };
    const gh = dirty();
    const { d } = deps(gh, { initialState: state });
    expect((await watch(env(), d)).outcome).toBe('already_dispatched');
  });

  it('dispatches for a newer head (or base) despite an earlier dispatch in the window', async () => {
    for (const previous of [{ headSha: 'c'.repeat(40) }, { headSha: HEAD, baseSha: 'e'.repeat(40) }]) {
      const state = emptyState();
      state.conflicts[`${REPO}#7`] = { dispatchedAt: new Date(0).toISOString(), ...previous };
      const gh = dirty();
      const { d, mem } = deps(gh, { initialState: state });
      expect((await watch(env(), d)).outcome).toBe('dispatched');
      expect(dispatches(gh.calls)).toHaveLength(1);
      expect(mem.state.conflicts[`${REPO}#7`].headSha).toBe(HEAD);
    }
  });

  it('stops when the shared (worker + watcher) hourly count is at max_runs_per_hour', async () => {
    // e.g. two direct worker dispatches already counted this hour, limit 2.
    const gh = dirty({ runs: { count: 2 }, runsLimit: 2 });
    const { d, mem } = deps(gh);
    expect((await watch(env(), d)).outcome).toBe('rate_limited');
    expect(dispatches(gh.calls)).toEqual([]);
    // The dedupe reservation is undone so a later sender may still cover it.
    expect(mem.state.conflicts).toEqual({});
  });

  it('fails closed when the shared counter is unreachable or unconfigured', async () => {
    for (const [opts, envOverrides] of [
      [{ runsStatus: 500 }, {}],
      [{ oidcStatus: 500 }, {}],
      [{}, { ACTIONS_ID_TOKEN_REQUEST_URL: '' }],
      [{}, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }],
      [{ hook: { status: 403, body: null } }, {}],
      [{ hook: { status: 200, body: {} } }, {}],
      [{ hook: { status: 200, body: { url: 'http://worker.test/' } } }, {}],
    ]) {
      const gh = dirty(opts);
      const { d, mem } = deps(gh);
      expect((await watch(env(envOverrides), d)).outcome).toBe('rate_limit_unavailable');
      expect(dispatches(gh.calls)).toEqual([]);
      expect(mem.state.conflicts).toEqual({});
    }
  });

  it('requests an OIDC token for the-intern-runs and sends it as a bearer token', async () => {
    const gh = dirty();
    const { d } = deps(gh);
    const logs = [];
    d.log = (l) => logs.push(l);
    expect((await watch(env(), d)).outcome).toBe('dispatched');
    expect(gh.oidcCalls).toHaveLength(1);
    expect(gh.oidcCalls[0].url.searchParams.get('audience')).toBe('the-intern-runs');
    expect(gh.oidcCalls[0].url.searchParams.get('api-version')).toBe('2.0');
    expect(gh.oidcCalls[0].auth).toBe(`Bearer ${OIDC_REQUEST_TOKEN}`);
    expect(gh.runCalls).toEqual([expect.objectContaining({ op: 'reserve', signed: true })]);
    expect(logs.join('\n')).not.toContain(OIDC_JWT);
  });

  it('a failed OIDC token fetch means no reservation and no dispatch', async () => {
    const gh = dirty({ oidcStatus: 403 });
    const { d, mem } = deps(gh);
    const res = await watch(env(), d);
    expect(res.outcome).toBe('rate_limit_unavailable');
    expect(res.reason).toMatch(/OIDC token request failed \(403\)/);
    expect(gh.runCalls).toEqual([]);
    expect(dispatches(gh.calls)).toEqual([]);
    expect(mem.state.conflicts).toEqual({});
  });

  it('releases both reservations when the dispatch fails, restoring an older entry', async () => {
    const older = { dispatchedAt: new Date(0).toISOString(), headSha: 'c'.repeat(40) };
    const state = emptyState();
    state.conflicts[`${REPO}#7`] = older;
    const gh = dirty({ dispatchStatus: 500 });
    const { d, mem } = deps(gh, { initialState: state });
    await expect(watch(env(), d)).rejects.toThrow(/failed/);
    expect(mem.state.conflicts).toEqual({ [`${REPO}#7`]: older });
    expect(gh.runCalls.map((c) => c.op)).toEqual(['reserve', 'release']);
    expect(gh.runs.count).toBe(0);
  });
});
