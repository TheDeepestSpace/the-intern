import { describe, it, expect } from 'vitest';
import {
  parseAuthorMarker, pickReviewer, sanitizeNoWake, wouldWake, shouldReview,
  beginRound, shouldAutoFix, checkRunPayload, buildReview, limitComment,
  normalizeFindings, patchLines, skippedCheckPayload, pickReviewerConfig, reviewConfig, coverage,
} from '../lib/pr-review.js';
import { main } from '../manage-review-rounds.js';

const base = { repo: 'o/r', pr: 5 };

describe('reviewer selection', () => {
  it('uses the other backend, configurable', () => {
    expect(pickReviewer('claude')).toBe('codex');
    expect(pickReviewer('codex')).toBe('claude');
    expect(pickReviewer('claude', { claude: 'claude' })).toBe('claude');
    expect(pickReviewer(undefined)).toBe('codex');
  });
  it('parses the author marker', () => {
    expect(parseAuthorMarker('x <!-- the-intern: backend=claude model=m1 -->')).toEqual({ backend: 'claude', model: 'm1' });
    expect(parseAuthorMarker('none')).toBeNull();
  });
});

describe('round counter and limit', () => {
  it('counts rounds and stops at the max with a one-time announcement', () => {
    let e = [];
    for (const [i, sha] of ['a', 'b', 'c'].entries()) {
      const r = beginRound(e, { ...base, headSha: sha });
      expect(r).toMatchObject({ action: 'review', round: i + 1 });
      e = r.entries;
    }
    const lim = beginRound(e, { ...base, headSha: 'd' });
    expect(lim).toMatchObject({ action: 'limit', round: 3, announce: true });
    const again = beginRound(lim.entries, { ...base, headSha: 'e' });
    expect(again).toMatchObject({ action: 'limit', announce: false });
  });
  it('honours a custom max and keys per repo+PR', () => {
    const r1 = beginRound([], { ...base, headSha: 'a', max: 1 });
    expect(beginRound(r1.entries, { ...base, headSha: 'b', max: 1 }).action).toBe('limit');
    expect(beginRound(r1.entries, { repo: 'o/r', pr: 6, headSha: 'b', max: 1 }).action).toBe('review');
  });
  it('does not re-review the same head', () => {
    const r = beginRound([], { ...base, headSha: 'a' });
    expect(beginRound(r.entries, { ...base, headSha: 'a' }).action).toBe('duplicate');
  });
  it('manual review runs past the limit and resets the counter', () => {
    let e = [];
    for (const s of ['a', 'b', 'c']) e = beginRound(e, { ...base, headSha: s }).entries;
    const m = beginRound(e, { ...base, headSha: 'c', manual: true });
    expect(m).toMatchObject({ action: 'review', round: 1 });
  });
  it('skips drafts and stale heads; autofix only for blocking and below max', () => {
    expect(shouldReview({ draft: true })).toEqual({ review: false, reason: 'draft' });
    expect(shouldReview({ headSha: 'a', latestHeadSha: 'b' }).reason).toBe('stale-head');
    expect(shouldReview({ headSha: 'a', latestHeadSha: 'a' }).review).toBe(true);
    expect(shouldAutoFix([{ blocking: false }], { round: 1 })).toBe(false);
    expect(shouldAutoFix([{ blocking: true }], { round: 1 })).toBe(true);
    expect(shouldAutoFix([{ blocking: true }], { round: 3 })).toBe(false);
  });
  it('manage-review-rounds drives the store', async () => {
    let seen;
    const update = async (mut, store) => { seen = store; return mut([]); };
    const res = await main({ REPO: 'o/r', PR: '9', HEAD_SHA: 'x', MAX_ROUNDS: '2' }, update);
    expect(seen.branch).toBe('review-rounds');
    expect(res).toMatchObject({ action: 'review', round: 1 });
  });
});

describe('no self-trigger', () => {
  it('neutralises bot mentions in every posted text', () => {
    const f = [{ blocking: true, path: 'a.js', line: 3, message: 'ping @the-intern-bot to fix', title: '@the-intern-bot' }];
    const reviewer = { backend: 'codex', model: 'gpt-x' };
    const texts = [
      buildReview({ findings: f, reviewer, round: 3, max: 3 }).body,
      JSON.stringify(buildReview({ findings: f, reviewer, round: 1, max: 3 }).comments),
      JSON.stringify(checkRunPayload({ findings: f, headSha: 's', reviewer, round: 1, max: 3 })),
      sanitizeNoWake('@The-Intern-Bot <!-- the-intern: backend=x -->'),
    ];
    for (const t of texts) expect(wouldWake(t)).toBe(false);
    expect(texts[2]).not.toContain('<!--');
  });
  it('limit comment hands back to the owner without waking the bot', () => {
    const c = limitComment({ max: 3 });
    expect(c).toContain('depth limit');
    expect(c).toContain('@TheDeepestSpace');
    expect(wouldWake(c)).toBe(false);
  });
});

describe('check run', () => {
  it('fails on blocking findings with annotations, passes otherwise', () => {
    const reviewer = { backend: 'codex' };
    const bad = checkRunPayload({ findings: [{ blocking: true, path: 'a', line: 2, message: 'm' }, { message: 'n' }], headSha: 's', reviewer, round: 2, max: 3 });
    expect(bad).toMatchObject({ name: 'the-intern review', conclusion: 'failure', head_sha: 's' });
    expect(bad.output.annotations).toHaveLength(1);
    expect(bad.output.annotations[0].annotation_level).toBe('failure');
    expect(checkRunPayload({ findings: [{ message: 'n' }], headSha: 's', reviewer, round: 1, max: 3 }).conclusion).toBe('success');
  });
});

describe('reviewer config', () => {
  it('maps the author backend to a reviewer backend and model', () => {
    const reviewers = { claude: { backend: 'codex', model: 'gpt-x' }, default: { backend: 'claude' } };
    expect(pickReviewerConfig('claude', reviewers)).toEqual({ backend: 'codex', model: 'gpt-x' });
    expect(pickReviewerConfig('agy', reviewers)).toEqual({ backend: 'claude', model: 'default' });
    expect(pickReviewerConfig('codex')).toEqual({ backend: 'claude', model: 'default' });
  });
  it('fills defaults and resolves repo aliases', () => {
    const cfg = reviewConfig({ repos: { a: 'O/R' }, review: { repos: ['a'] } });
    expect(cfg).toMatchObject({ max_rounds: 3, repos: ['o/r'], skip_head_branches: [], reviewers: {} });
  });
  it('covers only bot PRs on configured repos and branches', () => {
    const cfg = reviewConfig({ review: { repos: ['o/r'], skip_head_branches: ['specage/*'] } });
    const botPr = { user: { login: 'the-intern-bot[bot]' }, head: { ref: 'feat/x' } };
    const c = (pr, repo = 'o/r') => coverage({ cfg, repo, pr, botLogin: 'the-intern-bot' });
    expect(c(botPr).covered).toBe(true);
    expect(c({ ...botPr, user: { login: 'human' } }).covered).toBe(false);
    expect(c(botPr, 'o/other').covered).toBe(false);
    expect(c({ ...botPr, head: { ref: 'specage/p/1' } }).covered).toBe(false);
  });
});

describe('findings and review payload', () => {
  const reviewer = { backend: 'codex', model: 'default' };
  it('normalises untrusted model output', () => {
    const n = normalizeFindings({ summary: ' ok ', findings: [
      { severity: 'BLOCKING', path: '/a.js', line: '4', message: 'bad' },
      { severity: 'high', path: 'b.js', line: -1, message: 'x' },
      { message: '' }, null, 'str',
    ] });
    expect(n.summary).toBe('ok');
    expect(n.findings).toEqual([
      { blocking: true, path: 'a.js', line: 4, endLine: undefined, title: undefined, message: 'bad' },
      { blocking: false, path: 'b.js', line: undefined, endLine: undefined, title: undefined, message: 'x' },
    ]);
    expect(normalizeFindings('junk')).toEqual({ summary: '', findings: [] });
  });
  it('reads right-side diff lines from a patch', () => {
    const lines = patchLines('@@ -1,3 +10,4 @@ fn\n ctx\n-old\n+new\n+new2\n ctx2\n@@ -20 +30,2 @@\n+x\n ctx');
    expect([...lines]).toEqual([10, 11, 12, 13, 30, 31]);
  });
  it('posts one COMMENT review with an inline thread per on-diff finding', () => {
    const findings = [
      { blocking: true, path: 'a.js', line: 11, message: 'bug' },
      { blocking: false, path: 'a.js', line: 99, message: 'off diff' },
      { blocking: false, message: 'general' },
    ];
    const r = buildReview({ summary: 'Sum', findings, reviewer, round: 1, max: 3, diffLines: { 'a.js': new Set([10, 11]) } });
    expect(r.event).toBe('COMMENT');
    expect(r.comments).toEqual([{ path: 'a.js', line: 11, side: 'RIGHT', body: '**blocking**\n\nbug' }]);
    expect(r.body).toContain('1 blocking, 2 non-blocking');
    expect(r.body).toContain('off diff');
    expect(r.body).toContain('general');
  });
  it('adds the mention only for blocking findings under the round limit', () => {
    const blocking = [{ blocking: true, path: 'a', line: 1, message: 'm @the-intern-bot do it' }];
    const mention = (t) => t.split('@the-intern-bot').length - 1;
    const r1 = buildReview({ findings: blocking, reviewer, round: 2, max: 3 });
    expect(r1.wake).toBe(true);
    expect(mention(r1.body)).toBe(1);
    expect(r1.body.trimEnd().endsWith('push a fix.')).toBe(true);
    expect(r1.comments.every((c) => !wouldWake(c.body))).toBe(true);
    const atLimit = buildReview({ findings: blocking, reviewer, round: 3, max: 3 });
    expect(atLimit.wake).toBe(false);
    expect(wouldWake(atLimit.body)).toBe(false);
    expect(atLimit.body).toContain('depth limit reached');
    const clean = buildReview({ findings: [{ blocking: false, message: 'n' }], reviewer, round: 1, max: 3 });
    expect(wouldWake(clean.body)).toBe(false);
    expect(wouldWake(buildReview({ findings: [], reviewer, round: 1, max: 3 }).body)).toBe(false);
  });
  it('builds a neutral skipped check', () => {
    expect(skippedCheckPayload({ headSha: 's', reason: 'draft' })).toMatchObject({ name: 'the-intern review', conclusion: 'neutral', status: 'completed', head_sha: 's' });
  });
});
