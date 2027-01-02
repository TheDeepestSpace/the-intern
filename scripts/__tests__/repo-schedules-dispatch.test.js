import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { loadSpecFile, loadSpec, explain, eventFromDispatch, repoScheduleRepos } from '../lib/agentic-yaml.js';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { main, buildRequest, readRepo } = require('../repo-schedules.js');
const rs = require('../lib/repo-schedules.js');

const spec = loadSpecFile();
const SCHEDULER = 'github-actions[bot]';
const REPO = 'TheDeepestSpace/tbgwaf';
const req = (over = {}) => ({ prompt: `${REPO}:.the-intern/prompts/gen.md@$default`, repo: REPO, repo_scope: 'read', timeout: '90m', ...over });
const go = (over = {}, actor = SCHEDULER) => explain(spec, eventFromDispatch(actor, JSON.stringify(req(over))));

describe('scheduler caller (agentic.yaml)', () => {
  it('runs a job: token only for the declaring repo, read by default, default-branch prompt, lowered timeout', () => {
    const r = go();
    expect(r).toMatchObject({ matched: true, repo: REPO, access: [{ repo: REPO, scope: 'read' }], timeout_seconds: 5400 });
    expect(r.dispatch.prompt_source).toEqual({ repo: REPO, path: '.the-intern/prompts/gen.md', ref: '' });
    expect(r.secrets).toEqual([]);
  });
  it('grants read/write only when asked', () => {
    expect(go({ repo_scope: 'read/write' }).access).toEqual([{ repo: REPO, scope: 'read/write' }]);
  });
  it.each([
    ['a prompt from another repo', { prompt: 'TheDeepestSpace/other:.the-intern/prompts/a.md@$default' }, /prompt source .* not allowed/],
    ['a prompt outside .the-intern/prompts', { prompt: `${REPO}:README.md@$default` }, /prompt source .* not allowed/],
    ['a named branch', { prompt: `${REPO}:.the-intern/prompts/a.md@feature` }, /prompt source .* not allowed/],
    ['extra repos', { access: [{ repo: 'TheDeepestSpace/the-intern', scope: 'read' }] }, /not allowed/],
    ['a callback', { callback: { repo: 'TheDeepestSpace/specage', workflow: 'callback.yml' } }, /callback .* not allowed/],
    ['an inline prompt', { prompt: 'do it' }, /inline prompts are not allowed/],
    ['a foreign owner', { repo: 'evil/x', prompt: 'evil/x:.the-intern/prompts/a.md@$default' }, /not allowlisted/],
    ['a bad scope', { repo_scope: 'write' }, /repo_scope/],
    ['a bad timeout', { timeout: 'soon' }, /timeout/],
  ])('rejects %s', (_n, over, re) => {
    expect(go(over)).toMatchObject({ matched: false, reason: expect.stringMatching(re) });
  });
  it('does not let other callers use $default or $target prompts', () => {
    expect(go({}, 'specage-app[bot]')).toMatchObject({ matched: false });
  });
  it('a default-branch prompt is refused when the target repo differs from the prompt repo', () => {
    expect(go({ repo: 'TheDeepestSpace/other' })).toMatchObject({ matched: false, reason: expect.stringMatching(/prompt source/) });
  });
  it('$default is not granted by a glob ref', () => {
    const text = fs.readFileSync(new URL('../../agentic.yaml', import.meta.url), 'utf8').replace("refs: ['$default']", "refs: ['*']");
    const { spec: s } = loadSpec(text);
    expect(explain(s, eventFromDispatch(SCHEDULER, JSON.stringify(req())))).toMatchObject({ matched: false });
  });
  it('caps a caller at its target_scope ceiling', () => {
    const text = fs.readFileSync(new URL('../../agentic.yaml', import.meta.url), 'utf8').replace('target_scope: read/write ', 'target_scope: read ');
    const { spec: s } = loadSpec(text);
    expect(explain(s, eventFromDispatch(SCHEDULER, JSON.stringify(req({ repo_scope: 'read/write' }))))).toMatchObject({ matched: false, reason: expect.stringMatching(/may only grant read/) });
    expect(explain(s, eventFromDispatch(SCHEDULER, JSON.stringify(req())))).toMatchObject({ matched: true });
  });
});

describe('repo_schedules allowlist', () => {
  const withList = (list) => loadSpec(fs.readFileSync(new URL('../../agentic.yaml', import.meta.url), 'utf8').replace('repo_schedules:\n  repos: [tbgwaf]', `repo_schedules:\n  repos: ${JSON.stringify(list)}`));
  it('is an explicit allowlist and resolves aliases', () => {
    expect(repoScheduleRepos(spec)).toEqual([REPO]);
    expect(repoScheduleRepos(withList([]).spec)).toEqual([]);
    expect(repoScheduleRepos(withList(['calculator', 'TheDeepestSpace/tbgwaf']).spec)).toEqual(['TheDeepestSpace/calculator', REPO]);
  });
  it('rejects wildcards, unknown aliases and foreign owners', () => {
    expect(withList(['TheDeepestSpace/*']).errors.join()).toMatch(/repo_schedules/);
    expect(withList(['evil/x']).errors.join()).toMatch(/not allowlisted/);
    expect(withList(['nope']).errors.join()).toMatch(/undefined repo alias/);
  });
});

describe('collector', () => {
  const T = Date.parse('2026-01-02T03:20:00Z');
  const FILE = `version: 1\nschedules:\n  - name: gen\n    cron: '0 3 * * *'\n    prompt_file: .the-intern/prompts/gen.md\n    access: read/write\n    timeout: 2h\n`;
  const memStore = (init = {}) => {
    const s = { state: init, writes: 0 };
    s.readState = async () => s.state;
    s.updateState = async (fn) => { const { state, ...rest } = fn(s.state); if (JSON.stringify(state) !== JSON.stringify(s.state)) s.writes++; s.state = state; return rest; };
    return s;
  };
  const deps = (store, extra = {}) => ({
    now: () => T, store, mintToken: async () => 't',
    loadSpecFile: () => ({ repos: {}, repo_schedules: { repos: [REPO] } }),
    fetchImpl: async (url) => {
      const u = String(url);
      const json = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });
      if (u.includes('/contents/')) return { ok: true, status: 200, text: async () => FILE };
      if (u.includes('/pulls')) return json([]);
      return json({ default_branch: 'main' });
    },
    ...extra,
  });
  const env = { APP_ID: '1', APP_PRIVATE_KEY: 'k', GH_TOKEN: 'g', GITHUB_REPOSITORY: 'o/the-intern', TG_ADMIN_CHAT_ID: '1' };

  it('plans, persists state before dispatching, and sends the request', async () => {
    const store = memStore();
    const order = [];
    const fireDispatch = vi.fn(async () => { order.push(`dispatch@writes=${store.writes}`); });
    // main() calls getPrivateKey(env): give it a throwaway key shape via env.
    const r = await main({ ...env, APP_PRIVATE_KEY: 'x' }, deps(store, { fireDispatch, loadSpecFile: () => ({ repos: {}, repo_schedules: { repos: [REPO] } }) }));
    expect(r.dispatched).toEqual([`${REPO}#gen`]);
    expect(order).toEqual(['dispatch@writes=1']);
    expect(store.state[`${REPO}#gen`]).toMatchObject({ outcome: 'dispatched' });
    // Second tick: slot already handled.
    fireDispatch.mockClear();
    await main(env, deps(store, { fireDispatch }));
    expect(fireDispatch).not.toHaveBeenCalled();
  });
  it('reads config.yaml at the default branch, not schedules.yaml', async () => {
    const urls = [];
    const f = async (url) => {
      urls.push(String(url));
      if (String(url).includes('/contents/')) return { ok: true, status: 200, text: async () => FILE };
      return { ok: true, status: 200, json: async () => ({ default_branch: 'trunk' }) };
    };
    const r = await readRepo(REPO, 't', { fetchImpl: f });
    expect(r.file).toEqual({ text: FILE });
    expect(urls.filter((u) => u.includes('/contents/'))).toEqual([
      `https://api.github.com/repos/${REPO}/contents/.the-intern/config.yaml?ref=trunk`,
    ]);
  });
  it('falls back to the deprecated schedules.yaml with a warning when config.yaml is absent', async () => {
    const LEGACY = FILE.replace('schedules:', 'jobs:');
    const warn = vi.fn();
    const f = async (url) => {
      const u = String(url);
      if (u.includes('config.yaml')) return { ok: false, status: 404, text: async () => '' };
      if (u.includes('schedules.yaml')) return { ok: true, status: 200, text: async () => LEGACY };
      return { ok: true, status: 200, json: async () => ({ default_branch: 'main' }) };
    };
    const r = await readRepo(REPO, 't', { fetchImpl: f, warn });
    expect(r.file).toEqual({ text: LEGACY, legacy: true });
    expect(warn.mock.calls[0][0]).toMatch(/deprecated/);
    expect(rs.planTick({ repos: [r], now: T }).dispatches).toHaveLength(1);
  });
  it('treats a repo with neither file as absent', async () => {
    const f = async (url) => (String(url).includes('/contents/')
      ? { ok: false, status: 404, text: async () => '' }
      : { ok: true, status: 200, json: async () => ({ default_branch: 'main' }) });
    expect((await readRepo(REPO, 't', { fetchImpl: f })).file).toEqual({ absent: true });
  });
  it('does nothing when the allowlist is empty', async () => {
    const store = memStore();
    const r = await main(env, deps(store, { loadSpecFile: () => ({ repos: {}, repo_schedules: { repos: [] } }) }));
    expect(r.dispatched).toEqual([]);
    expect(store.writes).toBe(0);
  });
  it('records a dispatch failure and does not retry the slot', async () => {
    const store = memStore();
    const r = await main({ ...env, TG_ADMIN_CHAT_ID: '' }, deps(store, { fireDispatch: async () => { throw new Error('boom'); } }));
    expect(r.failed).toEqual([`${REPO}#gen`]);
    expect(store.state[`${REPO}#gen`].outcome).toBe('dispatch-failed');
  });
  it('builds a request the agentic.yaml scheduler entry accepts', () => {
    const plan = rs.planTick({ repos: [{ repo: REPO, defaultBranch: 'main', file: { text: FILE } }], now: T });
    const request = buildRequest(plan.dispatches[0]);
    expect(request).toMatchObject({ repo_scope: 'read/write', timeout: '120m', prompt: `${REPO}:.the-intern/prompts/gen.md@$default` });
    expect(explain(spec, eventFromDispatch(SCHEDULER, JSON.stringify(request)))).toMatchObject({ matched: true, timeout_seconds: 7200 });
  });
});
