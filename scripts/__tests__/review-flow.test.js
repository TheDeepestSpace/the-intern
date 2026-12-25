import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadSpecFile } from '../lib/agentic-yaml.js';
import { prepare } from '../prepare-review.js';
import { post } from '../post-review.js';
import { trigger } from '../trigger-pr-review.js';
import { gate } from '../pr-review-gate.js';
import { wouldWake } from '../lib/pr-review.js';

const REPO = 'TheDeepestSpace/the-intern';
const spec = loadSpecFile();
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-flow-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const write = (name, data) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
  return f;
};
const bot = { login: 'the-intern-bot[bot]' };
const prObj = (o = {}) => ({ number: 5, state: 'open', draft: false, user: bot, body: '', head: { sha: 'h1', ref: 'feat/x' }, ...o });

// Fake GitHub: routes by "METHOD path-prefix".
function fakeGh(routes) {
  const calls = [];
  const fn = async (p, o = {}) => {
    const method = o.method || 'GET';
    calls.push({ method, path: p, body: o.body });
    for (const [key, val] of Object.entries(routes).sort((a, b) => b[0].length - a[0].length)) {
      const [m, prefix] = key.split(' ');
      if (m === method && p.startsWith(prefix)) return typeof val === 'function' ? val(o, p) : val;
    }
    throw new Error(`unexpected ${method} ${p}`);
  };
  fn.calls = calls;
  return fn;
}

let seq = 0;
function agentFile(over = {}) {
  return write(`agent-${seq++}.json`, { agent: 'reviewer', spec, repo: REPO, issue_number: '5', params: { repo: REPO, pr_number: 5, author_backend: 'claude' }, ...over });
}
function outputs(env) {
  const o = {};
  for (const l of fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').split('\n').filter(Boolean)) {
    const i = l.indexOf('=');
    o[l.slice(0, i)] = l.slice(i + 1);
  }
  return o;
}
const prepEnv = (over = {}) => ({ AGENT_FILE: agentFile(over), GITHUB_OUTPUT: path.join(dir, 'out'), ...over.env });

describe('prepare-review', () => {
  it('picks the other backend from the author_backend param and claims round 1', async () => {
    const env = prepEnv();
    const claimed = [];
    const r = await prepare(env, {
      gh: fakeGh({ 'GET /repos/': prObj() }),
      claim: async (a) => { claimed.push(a); return { action: 'review', round: 1 }; },
    });
    expect(r).toMatchObject({ review_skip: 'false', backend: 'codex', model: 'default', round: 1, max_rounds: 3, head_sha: 'h1' });
    expect(claimed[0]).toMatchObject({ repo: REPO, pr: 5, headSha: 'h1', max: 3, manual: false });
    expect(outputs(env)).toMatchObject({ review_skip: 'false', backend: 'codex', round: '1' });
  });

  it('reads the author backend from the PR body marker and reviews a codex PR with claude', async () => {
    const env = prepEnv({ params: { repo: REPO, pr_number: 5 } });
    const r = await prepare(env, {
      gh: fakeGh({ 'GET /repos/': prObj({ body: '<sub>x</sub>\n<!-- the-intern: backend=codex model=m -->' }) }),
      claim: async () => ({ action: 'review', round: 2 }),
    });
    expect(r).toMatchObject({ backend: 'claude', round: 2 });
  });

  it('the owner manual comment claims a manual round and may override backend/model', async () => {
    const env = prepEnv({ agent: 'reviewer_manual', params: { backend: 'claude', model: 'opus-x' } });
    const claimed = [];
    const r = await prepare(env, { gh: fakeGh({ 'GET /repos/': prObj() }), claim: async (a) => { claimed.push(a); return { action: 'review', round: 1 }; } });
    expect(claimed[0].manual).toBe(true);
    expect(r).toMatchObject({ backend: 'claude', model: 'opus-x' });
  });

  it('skips a human PR with a neutral check', async () => {
    const env = prepEnv();
    const gh = fakeGh({ 'GET /repos/': prObj({ user: { login: 'human' } }), 'POST /repos/': {} });
    const r = await prepare(env, { gh, claim: async () => { throw new Error('must not claim'); } });
    expect(r.review_skip).toBe('true');
    const check = gh.calls.find((c) => c.path.endsWith('/check-runs'));
    expect(check.body).toMatchObject({ name: 'the-intern review', conclusion: 'neutral', head_sha: 'h1' });
  });

  it('skips drafts with a neutral check and stops silently on a duplicate head', async () => {
    const gh = fakeGh({ 'GET /repos/': prObj({ draft: true }), 'POST /repos/': {} });
    expect(await prepare(prepEnv(), { gh, claim: async () => { throw new Error('no'); } })).toMatchObject({ review_skip: 'true', review_reason: 'draft' });
    expect(gh.calls.some((c) => c.path.endsWith('/check-runs'))).toBe(true);

    const gh2 = fakeGh({ 'GET /repos/': prObj() });
    const r = await prepare(prepEnv(), { gh: gh2, claim: async () => ({ action: 'duplicate', round: 1 }) });
    expect(r).toMatchObject({ review_skip: 'true', review_reason: 'duplicate' });
    expect(gh2.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('at the limit: one-time comment (never waking the bot) and a neutral check; no repeat comment', async () => {
    const gh = fakeGh({ 'GET /repos/': prObj(), 'POST /repos/': {} });
    const r = await prepare(prepEnv(), { gh, claim: async () => ({ action: 'limit', round: 3, announce: true }) });
    expect(r.review_reason).toBe('limit');
    const comment = gh.calls.find((c) => c.path.endsWith('/issues/5/comments'));
    expect(comment.body.body).toContain('depth limit');
    expect(wouldWake(comment.body.body)).toBe(false);
    expect(gh.calls.some((c) => c.path.endsWith('/check-runs'))).toBe(true);

    const gh2 = fakeGh({ 'GET /repos/': prObj(), 'POST /repos/': {} });
    await prepare(prepEnv(), { gh: gh2, claim: async () => ({ action: 'limit', round: 3, announce: false }) });
    expect(gh2.calls.some((c) => c.path.endsWith('/comments'))).toBe(false);
  });
});

describe('post-review', () => {
  const env = (over = {}) => ({
    GH_TOKEN: 't', TARGET_REPO: REPO, ISSUE_NUMBER: '5', HEAD_SHA: 'h1', ROUND: '1', MAX_ROUNDS: '3',
    REVIEWER_BACKEND: 'codex', REVIEWER_MODEL: 'default', FINDINGS_FILE: write('f.json', {
      summary: 'Looks wrong.',
      findings: [
        { severity: 'blocking', path: 'a.js', line: 11, message: 'bug, ping @the-intern-bot' },
        { severity: 'non-blocking', path: 'a.js', line: 500, message: 'meh' },
      ],
    }), ...over,
  });
  const routes = (extra = {}) => ({
    'GET /repos/TheDeepestSpace/the-intern/pulls/5/files': [{ filename: 'a.js', patch: '@@ -1,2 +10,3 @@\n a\n+b\n+c' }],
    'GET /repos/TheDeepestSpace/the-intern/pulls/5': prObj(),
    'POST /repos/': {},
    ...extra,
  });

  it('posts one COMMENT review with the mention, inline thread and a red check', async () => {
    const gh = fakeGh(routes());
    const r = await post(env(), { gh });
    expect(r).toMatchObject({ posted: true, wake: true, blocking: 1 });
    const review = gh.calls.find((c) => c.path.endsWith('/pulls/5/reviews'));
    expect(review.body).toMatchObject({ event: 'COMMENT', commit_id: 'h1' });
    expect(review.body.comments).toHaveLength(1);
    expect(review.body.comments[0]).toMatchObject({ path: 'a.js', line: 11, side: 'RIGHT' });
    expect(review.body.body.split('@the-intern-bot').length - 1).toBe(1);
    expect(review.body.comments.some((c) => wouldWake(c.body))).toBe(false);
    const check = gh.calls.find((c) => c.path.endsWith('/check-runs'));
    expect(check.body).toMatchObject({ name: 'the-intern review', conclusion: 'failure', head_sha: 'h1' });
    expect(check.body.output.annotations.length).toBe(2);
    expect(wouldWake(JSON.stringify(check.body))).toBe(false);
  });

  it('at the round limit posts the review without the mention', async () => {
    const gh = fakeGh(routes());
    const r = await post(env({ ROUND: '3' }), { gh });
    expect(r.wake).toBe(false);
    expect(wouldWake(gh.calls.find((c) => c.path.endsWith('/reviews')).body.body)).toBe(false);
  });

  it('green check and no mention when only non-blocking findings', async () => {
    const gh = fakeGh(routes());
    await post(env({ FINDINGS_FILE: write('g.json', { summary: 's', findings: [{ severity: 'non-blocking', message: 'n' }] }) }), { gh });
    expect(gh.calls.find((c) => c.path.endsWith('/check-runs')).body.conclusion).toBe('success');
    expect(wouldWake(gh.calls.find((c) => c.path.endsWith('/reviews')).body.body)).toBe(false);
  });

  it('never hangs the check: missing findings, stale head, and a failed review post all end neutral', async () => {
    const gh1 = fakeGh(routes());
    expect((await post(env({ FINDINGS_FILE: path.join(dir, 'nope.json') }), { gh: gh1 })).reason).toBe('no-findings');
    expect(gh1.calls.find((c) => c.path.endsWith('/check-runs')).body.conclusion).toBe('neutral');
    expect(gh1.calls.some((c) => c.path.endsWith('/reviews'))).toBe(false);

    const gh2 = fakeGh(routes({ 'GET /repos/TheDeepestSpace/the-intern/pulls/5': prObj({ head: { sha: 'newer', ref: 'x' } }) }));
    expect((await post(env(), { gh: gh2 })).reason).toBe('stale-head');
    expect(gh2.calls.find((c) => c.path.endsWith('/check-runs')).body.conclusion).toBe('neutral');

    const gh3 = fakeGh(routes({ 'POST /repos/TheDeepestSpace/the-intern/pulls/5/reviews': () => { throw Object.assign(new Error('boom'), { status: 500 }); }, 'POST /repos/TheDeepestSpace/the-intern/check-runs': {} }));
    await expect(post(env(), { gh: gh3 })).rejects.toThrow('boom');
    expect(gh3.calls.find((c) => c.path.endsWith('/check-runs')).body.conclusion).toBe('neutral');
  });

  it('retries a 422 as a body-only review listing every finding', async () => {
    let n = 0;
    const gh = fakeGh(routes({ 'POST /repos/TheDeepestSpace/the-intern/pulls/5/reviews': (o) => { if (!n++) throw Object.assign(new Error('bad line'), { status: 422 }); return {}; }, 'POST /repos/TheDeepestSpace/the-intern/check-runs': {} }));
    await post(env(), { gh });
    const reviews = gh.calls.filter((c) => c.path.endsWith('/reviews'));
    expect(reviews).toHaveLength(2);
    expect(reviews[1].body.comments).toEqual([]);
    expect(reviews[1].body.body).toContain('bug');
  });
});

describe('trigger-pr-review', () => {
  const started = '2026-12-22T10:00:00Z';
  const env = (over = {}) => ({ AGENT_FILE: agentFile({ agent: 'default', trigger: 'comment' }), TARGET_REPO: REPO, RUN_STARTED_AT: started, BACKEND: 'Claude', RESULT_FILE: 'x', ...over });
  const deps = (list, commitDate, dispatched) => ({
    gh: fakeGh({
      'GET /repos/TheDeepestSpace/the-intern/pulls?': list,
      'GET /repos/TheDeepestSpace/the-intern/commits/': { commit: { committer: { date: commitDate } } },
    }),
    readResultText: () => ({ isError: false, text: '' }),
    dispatchAgent: async (a) => { dispatched.push(a); },
  });

  it('requests a review of a bot PR the session pushed to, carrying the author backend', async () => {
    const dispatched = [];
    const list = [{ ...prObj(), updated_at: '2026-12-22T10:30:00Z' }];
    const r = await trigger(env(), deps(list, '2026-12-22T10:20:00Z', dispatched));
    expect(r.fired).toEqual([5]);
    expect(dispatched).toEqual([{ agent: 'reviewer', parameters: { repo: REPO, pr_number: 5, author_backend: 'claude' } }]);
  });

  it('ignores PRs not pushed in this session, drafts, human PRs, failed sessions and reviewer sessions', async () => {
    const d1 = [];
    expect((await trigger(env(), deps([{ ...prObj(), updated_at: '2026-12-22T10:30:00Z' }], '2026-12-22T09:00:00Z', d1))).fired).toEqual([]);
    const d2 = [];
    const fresh = '2026-12-22T10:30:00Z';
    expect((await trigger(env(), deps([{ ...prObj({ draft: true }), updated_at: fresh }, { ...prObj({ user: { login: 'h' } }), updated_at: fresh }], fresh, d2))).fired).toEqual([]);
    const d3 = [];
    expect((await trigger(env(), { ...deps([{ ...prObj(), updated_at: fresh }], fresh, d3), readResultText: () => ({ isError: true }) })).reason).toBe('session failed');
    const d4 = [];
    expect((await trigger(env({ AGENT_FILE: agentFile({ agent: 'reviewer_manual' }) }), deps([{ ...prObj(), updated_at: fresh }], fresh, d4))).reason).toBe('reviewer session');
    expect([...d1, ...d2, ...d3, ...d4]).toEqual([]);
  });
});

describe('pr-review-gate', () => {
  const evt = (over = {}, sender = 'human') => write('event.json', {
    action: 'opened', sender: { login: sender },
    pull_request: { number: 8, draft: false, user: { login: 'human' }, head: { sha: 's8', ref: 'feat/y' }, base: { repo: { default_branch: 'main' } }, ...over },
  });

  it('posts a neutral skipped check on a human PR', async () => {
    const gh = fakeGh({ 'POST /repos/': {} });
    const r = await gate({ GITHUB_EVENT_PATH: evt(), GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'g' }, { spec, gh });
    expect(r.action).toBe('skipped-check');
    expect(gh.calls[0].body).toMatchObject({ head_sha: 's8', conclusion: 'neutral', name: 'the-intern review' });
  });

  it('skips specage/* bot PRs too, but requests review when a bot PR is readied or pushed by a human', async () => {
    const gh = fakeGh({ 'POST /repos/': {} });
    const specage = { user: { login: 'the-intern-bot[bot]' }, head: { sha: 's9', ref: 'specage/p/1' } };
    expect((await gate({ GITHUB_EVENT_PATH: evt(specage), GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'g' }, { spec, gh })).action).toBe('skipped-check');

    const dispatched = [];
    const dispatchAgent = async (a) => { dispatched.push(a); };
    const botPr = { user: bot };
    const e = (action, sender) => write('e.json', { action, sender: { login: sender }, pull_request: { number: 8, draft: false, ...botPr, head: { sha: 's', ref: 'feat/y' }, base: { repo: { default_branch: 'main' } } } });
    const run = (action, sender) => gate({ GITHUB_EVENT_PATH: e(action, sender), GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'g' }, { spec, gh, dispatchAgent });
    expect((await run('ready_for_review', 'human')).action).toBe('dispatched');
    expect((await run('synchronize', 'human')).action).toBe('dispatched');
    expect((await run('synchronize', 'the-intern-bot[bot]')).action).toBe('none');
    expect((await run('opened', 'the-intern-bot[bot]')).action).toBe('none');
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]).toEqual({ agent: 'reviewer', parameters: { repo: REPO, pr_number: 8, author_backend: '' } });
  });
});
