import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseCron, lastFireAt, parseSchedulesFile, planTick, minIntervalMinutes, markDispatchFailed } = require('../lib/repo-schedules.js');

const T = (s) => Date.parse(s);
const file = (jobs) => `version: 1\njobs:\n${jobs}`;
const JOB = `  - name: daily\n    cron: '0 3 * * *'\n    prompt_file: .the-intern/daily.md\n`;
const pr = (o) => ({ number: 1, state: 'open', head: 'x', labels: [], createdAt: '2026-01-02T03:10:00Z', ...o });
const repo = (text, extra = {}) => ({ repo: 'o/r', defaultBranch: 'main', file: { text }, prs: [], ...extra });

describe('cron', () => {
  it('finds latest fire', () => {
    expect(lastFireAt('0 3 * * *', T('2026-01-02T10:00:00Z'))).toBe(T('2026-01-02T03:00:00Z'));
    expect(lastFireAt('*/15 * * * *', T('2026-01-02T10:07:30Z'))).toBe(T('2026-01-02T10:00:00Z'));
    expect(lastFireAt('0 0 * * 1', T('2026-01-02T10:00:00Z'))).toBe(T('2025-12-29T00:00:00Z'));
  });
  it('rejects bad expressions', () => {
    expect(() => parseCron('* * * *')).toThrow();
    expect(() => parseCron('61 * * * *')).toThrow();
  });
  it('measures min interval', () => {
    expect(minIntervalMinutes('*/5 * * * *')).toBe(5);
    expect(minIntervalMinutes('0 3 * * *')).toBe(1440);
  });
});

describe('parseSchedulesFile', () => {
  it('accepts a valid file with defaults', () => {
    const r = parseSchedulesFile(file(JOB));
    expect(r.errors).toEqual([]);
    expect(r.jobs[0]).toMatchObject({ name: 'daily', timeoutMinutes: 60, backend: null, access: 'read', skipIfPrOpen: true });
  });
  it.each([
    ['secrets key', JOB + '    secrets: [X]\n', /unknown key "secrets"/],
    ['repos key', JOB + '    repos: [a/b]\n', /unknown key "repos"/],
    ['too frequent', file(JOB.replace("'0 3 * * *'", "'*/5 * * * *'")), /at most hourly/],
    ['path traversal', file(JOB.replace('.the-intern/daily.md', '../x.md')), /prompt_file/],
    ['bad access', JOB + '    access: write\n', /access/],
    ['bad backend', JOB + '    backend: gpt\n', /backend/],
    ['timeout too big', JOB + '    timeout: 24h\n', /timeout/],
    ['duplicate', JOB + JOB, /duplicate/],
  ])('rejects %s', (_n, body, re) => {
    const text = body.startsWith('version') ? body : file(body);
    const r = parseSchedulesFile(text);
    expect(r.jobs).toEqual([]);
    expect(r.errors.join()).toMatch(re);
  });
  it('rejects non-YAML and wrong version', () => {
    expect(parseSchedulesFile(': : :\n  - [').errors.length).toBe(1);
    expect(parseSchedulesFile('version: 2\njobs: []').errors.length).toBeGreaterThan(0);
  });
});

describe('planTick', () => {
  const now = T('2026-01-02T03:20:00Z');
  it('dispatches a due job and records state; second tick is a no-op', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    expect(a.dispatches).toHaveLength(1);
    expect(a.dispatches[0]).toMatchObject({ key: 'o/r#daily', ref: 'main', concurrency: 'repo-schedule-o/r#daily' });
    const b = planTick({ repos: [repo(file(JOB))], state: a.state, now: now + 600000 });
    expect(b.dispatches).toHaveLength(0);
  });
  it('fires again at the next cron time', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    const b = planTick({ repos: [repo(file(JOB))], state: a.state, now: now + 86400000 });
    expect(b.dispatches).toHaveLength(1);
  });
  it('marks stale fires as missed instead of running them', () => {
    const r = planTick({ repos: [repo(file(JOB))], now: T('2026-01-02T15:00:00Z') });
    expect(r.dispatches).toHaveLength(0);
    expect(r.state['o/r#daily'].outcome).toBe('missed');
    expect(r.reports[0]).toMatch(/missed/);
  });
  it('skips when the previous job PR is open', () => {
    const r = planTick({ repos: [repo(file(JOB), { prs: [pr({ number: 7, head: 'intern/daily/x' })] })], now });
    expect(r.dispatches).toHaveLength(0);
    expect(r.state['o/r#daily'].outcome).toBe('skipped-open-pr');
  });
  it('honours skip_if_pr_open: false', () => {
    const r = planTick({ repos: [repo(file(JOB + '    skip_if_pr_open: false\n'), { prs: [pr({ number: 7, head: 'intern/daily/x' })] })], now });
    expect(r.dispatches).toHaveLength(1);
  });
  it('caps jobs per tick and leaves the rest due', () => {
    const repos = ['a', 'b', 'c'].map((n) => repo(file(JOB), { repo: `o/${n}` }));
    const r = planTick({ repos, now, maxJobsPerTick: 2 });
    expect(r.dispatches).toHaveLength(2);
    expect(r.state['o/c#daily']).toBeUndefined();
    expect(r.reports.join()).toMatch(/deferred/);
    expect(planTick({ repos, state: r.state, now: now + 60000, maxJobsPerTick: 2 }).dispatches.map((d) => d.repo)).toEqual(['o/c']);
  });
  it('reports an invalid file and runs nothing from it', () => {
    const r = planTick({ repos: [repo('version: 1\njobs: nope')], now });
    expect(r.dispatches).toHaveLength(0);
    expect(r.reports[0]).toMatch(/o\/r: invalid .the-intern\/schedules.yaml/);
  });
  it('ignores repos without a file', () => {
    expect(planTick({ repos: [{ repo: 'o/x', defaultBranch: 'main', file: { absent: true } }], now })).toMatchObject({ dispatches: [], reports: [] });
  });
  it('passes the job access level through', () => {
    const r = planTick({ repos: [repo(file(JOB + '    access: read/write\n'))], now });
    expect(r.dispatches[0].access).toBe('read/write');
    expect(planTick({ repos: [repo(file(JOB))], now }).dispatches[0].access).toBe('read');
  });
  it('records the PR a run opened, then skips while that PR is open', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    const t2 = now + 3600000;
    // The agent opened PR 9 (label convention) after the fire.
    const found = pr({ number: 9, head: 'feature/other', labels: ['intern-job:daily'], createdAt: '2026-01-02T03:30:00Z' });
    const b = planTick({ repos: [repo(file(JOB), { prs: [found] })], state: a.state, now: t2 });
    expect(b.state['o/r#daily']).toMatchObject({ outcome: 'dispatched', pr: 9 });
    // Next day: recorded PR is still open under an unrelated branch/label-less view -> skip via number.
    const open = pr({ number: 9, head: 'whatever', labels: [] });
    const c = planTick({ repos: [repo(file(JOB), { prs: [open] })], state: b.state, now: now + 86400000 });
    expect(c.dispatches).toHaveLength(0);
    expect(c.state['o/r#daily']).toMatchObject({ outcome: 'skipped-open-pr', pr: 9 });
    // Merged: fires again.
    const d = planTick({ repos: [repo(file(JOB), { prs: [{ ...open, state: 'closed' }] })], state: b.state, now: now + 86400000 });
    expect(d.dispatches).toHaveLength(1);
  });
  it('ignores PRs created before the fire when recording', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    const old = pr({ number: 3, head: 'intern/daily/old', createdAt: '2025-12-30T00:00:00Z', state: 'closed' });
    const b = planTick({ repos: [repo(file(JOB), { prs: [old] })], state: a.state, now: now + 3600000 });
    expect(b.state['o/r#daily'].pr).toBeNull();
  });
  it('reports an invalid file once per distinct error set', () => {
    const bad = repo('version: 1\njobs: nope');
    const a = planTick({ repos: [bad], now });
    expect(a.reports).toHaveLength(1);
    const b = planTick({ repos: [bad], state: a.state, now });
    expect(b.reports).toHaveLength(0);
    const c = planTick({ repos: [repo('version: 2\njobs: nope')], state: b.state, now });
    expect(c.reports).toHaveLength(1);
    const d = planTick({ repos: [repo(file(JOB))], state: c.state, now });
    expect(d.state._invalid).toBeUndefined();
  });
  it('prunes state for removed jobs, absent files and repos off the allowlist', () => {
    const a = planTick({ repos: [repo(file(JOB)), repo(file(JOB), { repo: 'o/gone' })], now });
    const b = planTick({ repos: [repo(file(JOB.replace('daily', 'other')))], state: a.state, now: now + 60000 });
    expect(Object.keys(b.state).filter((k) => k !== '_invalid').sort()).toEqual(['o/r#other']);
    expect(planTick({ repos: [{ repo: 'o/r', defaultBranch: 'main', file: { absent: true } }], state: b.state, now }).state).toEqual({});
  });
  it('keeps state when a file could not be read', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    const b = planTick({ repos: [{ repo: 'o/r', defaultBranch: 'main', file: { error: 'boom' } }], state: a.state, now });
    expect(b.state).toEqual(a.state);
  });
  it('records a failed dispatch without re-firing the slot', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    const s = markDispatchFailed(a.state, 'o/r#daily');
    expect(s['o/r#daily'].outcome).toBe('dispatch-failed');
    expect(planTick({ repos: [repo(file(JOB))], state: s, now: now + 60000 }).dispatches).toHaveLength(0);
  });
});
