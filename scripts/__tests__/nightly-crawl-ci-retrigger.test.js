import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  matchesPathFilter,
  parsePullRequestTrigger,
  anyWorkflowCovers,
  decideCiRetrigger,
  markCiRetriggered,
  emptyState,
  parseState,
  pruneState,
  buildReport,
} from '../nightly-crawl-store.js';
import { plan } from '../nightly-crawl.js';

const CI_YAML = `name: CI
on:
  push:
    branches: [main]
  pull_request:
    paths:
      - 'worker/**'
      - 'scripts/**'
      - 'package.json'
jobs: {}
`;

describe('path filter matching', () => {
  it('matches ** , * and exact paths; honours ! negation', () => {
    expect(matchesPathFilter('scripts/a/b.js', ['scripts/**'])).toBe(true);
    expect(matchesPathFilter('package.json', ['package.json'])).toBe(true);
    expect(matchesPathFilter('docs/x.md', ['scripts/**'])).toBe(false);
    expect(matchesPathFilter('a/b.md', ['*.md'])).toBe(false);
    expect(matchesPathFilter('x.md', ['*.md'])).toBe(true);
    expect(matchesPathFilter('scripts/a.test.js', ['scripts/**', '!**.test.js'])).toBe(false);
  });

  it('reads pull_request triggers from workflow yaml', () => {
    expect(parsePullRequestTrigger(CI_YAML).paths).toEqual(['worker/**', 'scripts/**', 'package.json']);
    expect(parsePullRequestTrigger('on: [push]\n')).toBeNull();
    expect(parsePullRequestTrigger('on:\n  push: {}\n')).toBeNull();
    expect(parsePullRequestTrigger('on:\n  pull_request:\n')).toEqual({ paths: null, pathsIgnore: null });
    expect(parsePullRequestTrigger('on: pull_request\n')).toEqual({ paths: null, pathsIgnore: null });
  });

  it('covers files per paths / paths-ignore', () => {
    const t = [parsePullRequestTrigger(CI_YAML)];
    expect(anyWorkflowCovers(t, ['scripts/x.js'])).toBe(true);
    expect(anyWorkflowCovers(t, ['README.md'])).toBe(false);
    expect(anyWorkflowCovers([], ['scripts/x.js'])).toBe(false);
    const ign = [parsePullRequestTrigger('on:\n  pull_request:\n    paths-ignore: ["docs/**"]\n')];
    expect(anyWorkflowCovers(ign, ['docs/a.md'])).toBe(false);
    expect(anyWorkflowCovers(ign, ['docs/a.md', 'src/a.js'])).toBe(true);
  });
});

describe('decideCiRetrigger', () => {
  it('retriggers once per head sha, then reports never-started', () => {
    const key = 'o/r#1';
    expect(decideCiRetrigger({ key, state: emptyState(), headSha: 'a', covered: true }).action).toBe('retrigger');
    const s = markCiRetriggered(emptyState(), key, 'a', 1000);
    expect(decideCiRetrigger({ key, state: s, headSha: 'a', covered: true }).action).toBe('never-started');
    expect(decideCiRetrigger({ key, state: s, headSha: 'b', covered: true }).action).toBe('retrigger');
  });
  it('reports uncovered PRs as no-ci-expected', () => {
    expect(decideCiRetrigger({ key: 'o/r#1', state: emptyState(), headSha: 'a', covered: false }).action).toBe('no-ci-expected');
  });
  it('persists and prunes ciRetrigger state', () => {
    const s = markCiRetriggered(emptyState(), 'o/r#1', 'a');
    expect(parseState(JSON.stringify(s)).ciRetrigger['o/r#1'].sha).toBe('a');
    expect(pruneState(s, [], ['o/r']).ciRetrigger).toEqual({});
  });
});

describe('report sections', () => {
  it('lists retriggered, never-started and no-ci-expected PRs', () => {
    const r = buildReport({
      ciRetriggered: [{ key: 'o/r#1', url: 'u1', sha: 'abcdef123', openedBy: 'the-intern-bot[bot]' }],
      ciNeverStarted: [{ key: 'o/r#2', url: 'u2' }],
      noCiExpected: [{ key: 'o/r#3', url: 'u3' }],
    });
    expect(r.shouldSend).toBe(true);
    expect(r.text).toContain('CI retriggered via close/reopen (1)');
    expect(r.text).toContain('CI never started after retrigger (1)');
    expect(r.text).toContain('no CI expected (path-filtered) (1)');
    expect(r.subject).toContain('1 CI never started');
  });
  it('does not send for no-ci-expected alone', () => {
    expect(buildReport({ noCiExpected: [{ key: 'o/r#3', url: 'u3' }] }).shouldSend).toBe(false);
  });
});

describe('plan: missing CI on bot PRs', () => {
  let tmp; let cwd;
  beforeEach(() => { cwd = process.cwd(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-ci-')); process.chdir(tmp); });
  afterEach(() => { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); });

  const botPr = (number, sha) => ({
    number, state: 'open', title: 't', html_url: `https://github.com/o/r/pull/${number}`,
    user: { login: 'the-intern-bot[bot]' }, head: { ref: 'f', sha }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean',
  });

  function run(files, initial = emptyState()) {
    const prs = [botPr(1, 'sha1')];
    const calls = [];
    const json = (body, status = 200) => ({ ok: status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body, headers: { get: () => null } });
    const fetchImpl = vi.fn(async (url, opts = {}) => {
      const rel = url.replace('https://api.github.com', '');
      const method = opts.method || 'GET';
      calls.push(`${method} ${rel}`);
      if (rel.startsWith('/repos/o/r/pulls?state=open')) return json(prs);
      if (rel === '/repos/o/r/pulls/1' && method === 'GET') return json(prs[0]);
      if (rel === '/repos/o/r/pulls/1' && method === 'PATCH') return json({});
      if (rel.includes('/check-runs')) return json({ check_runs: [] });
      if (rel.endsWith('/status')) return json({ state: 'pending', total_count: 0, statuses: [] });
      if (rel.startsWith('/repos/o/r/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
      if (rel.startsWith('/repos/o/r/contents/.github/workflows?')) return json([{ name: 'ci.yaml', path: '.github/workflows/ci.yaml' }]);
      if (rel.startsWith('/repos/o/r/contents/.github/workflows/ci.yaml')) return json(CI_YAML);
      if (rel.startsWith('/repos/o/r/pulls/1/files')) return json(files.map((filename) => ({ filename })));
      if (rel.startsWith('/repos/o/r/commits/sha1')) return json({ committer: { login: 'the-intern-bot[bot]' } });
      return json('nope', 404);
    });
    let state = initial;
    const deps = {
      fetchImpl, mintToken: async () => 't', enumerateRepos: async () => [{ repo: 'o/r', installationId: 1, defaultBranch: 'main' }],
      now: () => 1000, readState: async () => state,
      updateState: async (fn) => { const { state: n } = fn(state); state = n; return {}; },
    };
    return plan({ GH_TOKEN: 'x', GITHUB_REPOSITORY: 'o/ti', PLAN_FILE: 'plan.json' }, deps).then((out) => ({ out, calls, state: () => state }));
  }

  it('closes and reopens a covered PR once and records the sha', async () => {
    const { out, calls, state } = await run(['scripts/a.js']);
    expect(out.ciRetriggers).toMatchObject([{ key: 'o/r#1', action: 'retrigger', openedBy: 'the-intern-bot[bot]' }]);
    expect(calls.filter((c) => c === 'PATCH /repos/o/r/pulls/1')).toHaveLength(2);
    expect(state().ciRetrigger['o/r#1'].sha).toBe('sha1');
    // next crawl, same sha: no second retrigger
    const again = await run(['scripts/a.js'], state());
    expect(again.out.ciRetriggers[0].action).toBe('never-started');
    expect(again.calls.filter((c) => c.startsWith('PATCH'))).toHaveLength(0);
  });

  it('reports path-filtered PRs as no CI expected without retriggering', async () => {
    const { out, calls } = await run(['README.md']);
    expect(out.ciRetriggers[0].action).toBe('no-ci-expected');
    expect(calls.filter((c) => c.startsWith('PATCH'))).toHaveLength(0);
  });
});

describe('plan: missing CI on Dependabot PRs', () => {
  let tmp; let cwd;
  beforeEach(() => { cwd = process.cwd(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-dep-')); process.chdir(tmp); });
  afterEach(() => { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('retriggers once per sha', async () => {
    const pr = {
      number: 1, state: 'open', title: 'Bump x from 1.0.0 to 1.0.1', html_url: 'https://github.com/o/r/pull/1', labels: [],
      user: { login: 'dependabot[bot]' }, head: { ref: 'dependabot/npm/x', sha: 'sha1' }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean',
    };
    const calls = [];
    const json = (body) => ({ ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body, headers: { get: () => null } });
    const fetchImpl = vi.fn(async (url, opts = {}) => {
      const rel = url.replace('https://api.github.com', '');
      const method = opts.method || 'GET';
      calls.push(`${method} ${rel}`);
      if (rel.startsWith('/repos/o/r/pulls?state=open')) return json([pr]);
      if (rel === '/repos/o/r/pulls/1' && method === 'GET') return json(pr);
      if (rel === '/repos/o/r/pulls/1' && method === 'PATCH') return json({});
      if (rel.startsWith('/repos/o/r/pulls/1') && rel.includes('files')) return json([{ filename: 'package.json' }]);
      if (rel.includes('/check-runs')) return json({ check_runs: [] });
      if (rel.endsWith('/status')) return json({ state: 'pending', total_count: 0, statuses: [] });
      if (rel.startsWith('/repos/o/r/actions/runs')) return json({ total_count: 0, workflow_runs: [] });
      if (rel.startsWith('/repos/o/r/contents/.github/workflows?')) return json([{ name: 'ci.yaml', path: '.github/workflows/ci.yaml' }]);
      if (rel.startsWith('/repos/o/r/contents/.github/workflows/ci.yaml')) return json(CI_YAML);
      if (rel.startsWith('/repos/o/r/commits/sha1')) return json({ committer: { login: 'dependabot[bot]' } });
      if (rel === '/repos/o/r/pulls/1' || rel.includes('dependabot/alerts')) return json([]);
      return json([]);
    });
    let state = emptyState();
    const deps = {
      fetchImpl, mintToken: async () => 't', enumerateRepos: async () => [{ repo: 'o/r', installationId: 1, defaultBranch: 'main' }],
      now: () => 1000, readState: async () => state,
      updateState: async (fn) => { const { state: n } = fn(state); state = n; return {}; },
    };
    const env = { GH_TOKEN: 'x', GITHUB_REPOSITORY: 'o/ti', PLAN_FILE: 'plan.json' };
    const out = await plan(env, deps);
    expect(out.ciRetriggers).toMatchObject([{ key: 'o/r#1', action: 'retrigger' }]);
    expect(calls.filter((c) => c === 'PATCH /repos/o/r/pulls/1')).toHaveLength(2);
    expect(state.ciRetrigger['o/r#1'].sha).toBe('sha1');
    calls.length = 0;
    const again = await plan(env, deps);
    expect(again.ciRetriggers[0].action).toBe('never-started');
    expect(calls.filter((c) => c.startsWith('PATCH'))).toHaveLength(0);
  });
});
