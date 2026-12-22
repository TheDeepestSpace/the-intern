import { describe, it, expect } from 'vitest';
import {
  parseAuthorMarker, pickReviewer, sanitizeNoWake, wouldWake, shouldReview,
  beginRound, shouldAutoFix, checkRunPayload, buildReviewBody, limitComment,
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
      buildReviewBody({ findings: f, reviewer, round: 1, max: 3 }),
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
