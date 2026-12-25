import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const n = require('../lib/stale-pr-nudge.js');
const { nudgeStalePrs } = require('../nightly-crawl.js');

const NOW = Date.parse('2026-11-01T04:30:00Z');
const DAY = 86400000;
const mk = (number, ageDays, extra = {}) => ({ number, state: 'open', title: `t${number}`, html_url: `https://github.com/acme/w/pull/${number}`, updated_at: new Date(NOW - ageDays * DAY).toISOString(), ...extra });

describe('selectStalePrs', () => {
  it('keeps PRs idle >= 2d, oldest first, and drops WIP drafts only', () => {
    const out = n.selectStalePrs([
      mk(1, 1.9), mk(2, 2), mk(3, 9), mk(4, 5, { draft: true, title: 'WIP: x' }), mk(5, 4, { draft: true, title: 'real work' }),
    ], NOW);
    expect(out.map((p) => p.number)).toEqual([3, 5, 2]);
  });
});

describe('hasNudgeAsLatest', () => {
  it('is true only when our marker is the latest comment', () => {
    const nudge = { body: `${n.NUDGE_MARKER}\nx`, created_at: '2026-10-30T00:00:00Z' };
    const later = { body: 'hi', created_at: '2026-10-31T00:00:00Z' };
    expect(n.hasNudgeAsLatest([])).toBe(false);
    expect(n.hasNudgeAsLatest([later, nudge])).toBe(false);
    expect(n.hasNudgeAsLatest([nudge])).toBe(true);
    expect(n.hasNudgeAsLatest([nudge, later])).toBe(false);
  });
});

describe('summarizeThreads / buildNudgeComment', () => {
  const nodes = [
    { isResolved: false, isOutdated: false, comments: { nodes: [{ path: 'a.js', line: 3, url: 'https://x/1' }] } },
    { isResolved: true, isOutdated: false, comments: { nodes: [{ path: 'b.js', line: 1, url: 'https://x/2' }] } },
  ];
  it('lists only unresolved threads', () => {
    expect(n.summarizeThreads(nodes)).toEqual([{ path: 'a.js', line: 3, url: 'https://x/1' }]);
  });
  it('suggests merging when clean', () => {
    const b = n.buildNudgeComment({ number: 7, threads: [], ci: { green: true, failing: [] }, mergeable: true });
    expect(b).toContain('All threads resolved — ready to merge?');
    expect(b).toContain(n.NUDGE_MARKER);
  });
  it('says CI: none and never suggests merging when no CI ran', () => {
    const b = n.buildNudgeComment({ number: 7, threads: [], ci: { green: false, none: true, failing: [] }, mergeable: true });
    expect(b).toContain('CI: none.');
    expect(b).not.toContain('ready to merge');
    expect(b).toContain('retrigger CI');
  });
  it('lists decisions otherwise, never mentions the bot or code blocks', () => {
    const b = n.buildNudgeComment({ number: 7, threads: n.summarizeThreads(nodes), ci: { green: false, failing: ['@the-intern-bot `x`'] }, mergeable: false });
    expect(b).toContain('Owner decision needed:');
    expect(b).toContain('- a.js:3 — https://x/1');
    expect(b).toContain('@TheDeepestSpace');
    expect(b).not.toMatch(/the-intern-bot/i);
    expect(b).not.toContain('`');
    expect(b.match(/@\S+/g)).toEqual(['@TheDeepestSpace']);
  });
});

describe('nudgeStalePrs', () => {
  function setup(pulls, commentsFor = () => []) {
    const posted = [];
    const fetchImpl = vi.fn(async (url, opts = {}) => {
      const u = url.replace('https://api.github.com', '');
      const res = (body, status = 200) => ({ ok: true, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
      let m;
      if ((m = u.match(/issues\/(\d+)\/comments\?/)) && (opts.method || 'GET') === 'GET') return res(commentsFor(Number(m[1])));
      if (opts.method === 'POST' && /issues\/\d+\/comments$/.test(u)) { posted.push(JSON.parse(opts.body)); return res({}); }
      if (/\/pulls\/\d+$/.test(u)) return res({ state: 'open', mergeable: true, mergeable_state: 'clean', head: { sha: 's' } });
      if (u.includes('/check-runs')) return res({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
      if (u.includes('/status')) return res({ state: 'success', statuses: [] });
      if (u === '/graphql') return res({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      throw new Error(`unrouted ${u}`);
    });
    return { posted, run: (opts = {}) => nudgeStalePrs(pulls.map((pr) => ({ repo: 'acme/w', token: 't', pr })), { dryRun: false, now: NOW, ...opts }, { fetchImpl, sleep: async () => {} }) };
  }

  it('caps at 5, oldest first', async () => {
    const s = setup(Array.from({ length: 8 }, (_, i) => mk(i + 1, 3 + i)));
    const out = await s.run();
    expect(out.map((o) => o.key)).toEqual(['acme/w#8', 'acme/w#7', 'acme/w#6', 'acme/w#5', 'acme/w#4']);
    expect(s.posted).toHaveLength(5);
  });

  it('is idempotent and does not spend the cap on already-nudged PRs', async () => {
    const nudged = [{ body: n.NUDGE_MARKER, created_at: '2026-10-30T00:00:00Z' }];
    const s = setup([mk(1, 9), mk(2, 3)], (num) => (num === 1 ? nudged : []));
    const out = await s.run();
    expect(out.map((o) => o.key)).toEqual(['acme/w#2']);
    expect(s.posted[0].body).toContain('ready to merge?');
  });

  it('posts nothing on dry run', async () => {
    const s = setup([mk(1, 9)]);
    await s.run({ dryRun: true });
    expect(s.posted).toHaveLength(0);
  });
});
