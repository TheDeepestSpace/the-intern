import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseCron, lastFireAt, parseSchedulesFile, parseConfigSchedules, planTick, minIntervalMinutes, markDispatchFailed } = require('../lib/repo-schedules.js');

const T = (s) => Date.parse(s);
const file = (jobs) => `version: 1\njobs:\n${jobs}`;
const config = (jobs, extra = '') => `version: 1\n${extra}schedules:\n${jobs}`;
const JOB = `  - name: daily\n    cron: '0 3 * * *'\n    prompt_file: .the-intern/daily.md\n`;
const repo = (text, extra = {}) => ({ repo: 'o/r', defaultBranch: 'main', file: { text, legacy: text.includes('\njobs:') }, ...extra });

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
    expect(r.jobs[0]).toMatchObject({ name: 'daily', timeoutMinutes: 60, backend: null, access: 'read' });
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

describe('parseConfigSchedules (.the-intern/config.yaml)', () => {
  it('reads jobs from the schedules key', () => {
    const r = parseConfigSchedules(config(JOB, 'fly:\n  org: my-org\n'));
    expect(r).toMatchObject({ errors: [], absent: false });
    expect(r.jobs[0]).toMatchObject({ name: 'daily', access: 'read' });
  });
  it('treats a config without schedules as no jobs', () => {
    expect(parseConfigSchedules('version: 1\nfly:\n  org: x\n')).toEqual({ jobs: [], errors: [], absent: true });
  });
  it('rejects unknown top-level keys, a bad version and invalid jobs', () => {
    expect(parseConfigSchedules(config(JOB, 'jobs: []\n')).errors.join()).toMatch(/unknown top-level key "jobs"/);
    expect(parseConfigSchedules(config(JOB).replace('version: 1', 'version: 2')).errors.join()).toMatch(/version/);
    expect(parseConfigSchedules(config(JOB + '    secrets: [X]\n')).errors.join()).toMatch(/schedules\[0\]: unknown key "secrets"/);
    expect(parseConfigSchedules('version: 1\nschedules: []\n').errors.join()).toMatch(/non-empty/);
  });
  it('plans from config.yaml and reports its path when invalid', () => {
    const now = T('2026-01-02T03:20:00Z');
    expect(planTick({ repos: [{ repo: 'o/r', defaultBranch: 'main', file: { text: config(JOB) } }], now }).dispatches).toHaveLength(1);
    const bad = planTick({ repos: [{ repo: 'o/r', defaultBranch: 'main', file: { text: 'version: 1\nschedules: 3\n' } }], now });
    expect(bad.reports[0]).toMatch(/invalid \.the-intern\/config\.yaml on main/);
    const none = planTick({ repos: [{ repo: 'o/r', defaultBranch: 'main', file: { text: 'version: 1\n' } }], now });
    expect(none).toMatchObject({ dispatches: [], reports: [] });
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
  it('rejects the removed skip_if_pr_open key', () => {
    expect(parseSchedulesFile(file(JOB + '    skip_if_pr_open: true\n')).errors.join()).toMatch(/unknown key "skip_if_pr_open"/);
  });
  it('is PR-agnostic: fires every due slot and records no PR', () => {
    const a = planTick({ repos: [repo(file(JOB))], now });
    expect(a.dispatches).toHaveLength(1);
    expect(a.state['o/r#daily']).toEqual({ lastFire: expect.any(Number), firedAt: now, outcome: 'dispatched' });
    const b = planTick({ repos: [repo(file(JOB))], state: a.state, now: now + 86400000 });
    expect(b.dispatches).toHaveLength(1);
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
