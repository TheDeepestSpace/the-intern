import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  CLEAN_WORKFLOWS,
  KEEP_WORKFLOWS,
  selectRuns,
  listCompletedRuns,
  rateLimitWaitMs,
  minAgeMinutes,
  cleanup,
  summarize,
  main,
} from '../cleanup-agent-runs.js';
import { buildReport } from '../nightly-crawl-store.js';

const NOW = Date.parse('2026-12-30T04:30:00Z');
const HOUR = 3_600_000;
const REPO = 'o/the-intern';

function run(id, { workflow = 'dispatcher.yml', status = 'completed', ageMs = 2 * HOUR, extra = {} } = {}) {
  return {
    id,
    path: `.github/workflows/${workflow}`,
    status,
    updated_at: new Date(NOW - ageMs).toISOString(),
    display_title: `private title ${id}`,
    ...extra,
  };
}

function res(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => h.get(name.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body ?? ''),
  };
}

// Fake Actions API: `runsByWorkflow` maps a workflow file to its runs, served
// `pageSize` at a time with a Link header; DELETE records the id.
function fakeApi(runsByWorkflow, { pageSize = 100, onDelete } = {}) {
  const calls = [];
  const deleted = [];
  const fetchImpl = vi.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({ method, url });
    const u = new URL(url);
    const list = u.pathname.match(/\/actions\/workflows\/([^/]+)\/runs$/);
    if (method === 'GET' && list) {
      const wf = decodeURIComponent(list[1]);
      if (!(wf in runsByWorkflow)) return res(404, { message: 'Not Found' });
      if (runsByWorkflow[wf] instanceof Error) return res(500, { message: 'boom' });
      const page = Number(u.searchParams.get('page') || 1);
      const all = runsByWorkflow[wf];
      const slice = all.slice((page - 1) * pageSize, page * pageSize);
      const headers = {};
      if (page * pageSize < all.length) {
        u.searchParams.set('page', String(page + 1));
        headers.Link = `<${u.toString()}>; rel="next"`;
      }
      return res(200, { total_count: all.length, workflow_runs: slice }, headers);
    }
    const del = u.pathname.match(/\/actions\/runs\/(\d+)$/);
    if (method === 'DELETE' && del) {
      const id = Number(del[1]);
      const custom = onDelete && onDelete(id);
      if (custom) return custom;
      deleted.push(id);
      return res(204, null);
    }
    return res(404, { message: 'unexpected' });
  });
  return { fetchImpl, calls, deleted };
}

const baseEnv = { GH_TOKEN: 't', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '999' };
const deps = (api, more = {}) => ({ fetchImpl: api.fetchImpl, sleep: async () => {}, now: () => NOW, settings: {}, ...more });

describe('workflow allowlist', () => {
  const dir = path.join(__dirname, '..', '..', '.github', 'workflows');
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();

  it('classifies every workflow file exactly once', () => {
    expect([...CLEAN_WORKFLOWS, ...KEEP_WORKFLOWS].sort()).toEqual(files);
    expect(new Set([...CLEAN_WORKFLOWS, ...KEEP_WORKFLOWS]).size).toBe(files.length);
  });

  it('cleans the agent workflows and never CI, image builds or PR checks', () => {
    for (const f of ['dispatcher.yml', 'telegram-session.yml', 'specage.yml', 'security-researcher.yml', 'dead-code-hunter.yml', 'optimizer.yml', 'nightly-crawl.yml']) {
      expect(CLEAN_WORKFLOWS).toContain(f);
    }
    for (const f of ['ci.yaml', 'docker-build.yml', 'docker-image.yml', 'pr-review-gate.yml', 'trigger-coderabbit-for-bot-prs.yml']) {
      expect(CLEAN_WORKFLOWS).not.toContain(f);
    }
  });

  it('never cleans a workflow that runs on pull requests', () => {
    for (const f of CLEAN_WORKFLOWS) {
      expect(fs.readFileSync(path.join(dir, f), 'utf8')).not.toMatch(/^\s*(pull_request|pull_request_target|push):/m);
    }
  });
});

describe('selectRuns', () => {
  const opts = { now: NOW, minAgeMs: HOUR, currentRunId: '999' };

  it('selects only allowlisted workflows', () => {
    const { selected, skipped } = selectRuns([run(1), run(2, { workflow: 'ci.yaml' }), run(3, { workflow: 'pr-review-gate.yml' }), run(4, { workflow: 'telegram-session.yml' })], opts);
    expect(selected.map((r) => r.id)).toEqual([1, 4]);
    expect(skipped.notAllowlisted).toBe(2);
  });

  it('applies the age cutoff to the completion time', () => {
    const { selected, skipped } = selectRuns([run(1, { ageMs: HOUR + 1000 }), run(2, { ageMs: HOUR - 1000 }), run(3, { ageMs: HOUR })], opts);
    expect(selected.map((r) => r.id)).toEqual([1, 3]);
    expect(skipped.tooYoung).toBe(1);
  });

  it('keeps a long run that only just finished', () => {
    const r = run(1, { ageMs: 60_000, extra: { created_at: new Date(NOW - 5 * HOUR).toISOString() } });
    expect(selectRuns([r], opts).selected).toEqual([]);
  });

  it('skips queued, in-progress and waiting runs whatever their age', () => {
    const runs = ['queued', 'in_progress', 'waiting', 'requested', 'pending'].map((status, i) => run(i + 1, { status, ageMs: 48 * HOUR }));
    const { selected, skipped } = selectRuns(runs, opts);
    expect(selected).toEqual([]);
    expect(skipped.notCompleted).toBe(5);
  });

  it('never selects the current run', () => {
    const { selected, skipped } = selectRuns([run(999, { workflow: 'nightly-crawl.yml' }), run(998, { workflow: 'nightly-crawl.yml' })], opts);
    expect(selected.map((r) => r.id)).toEqual([998]);
    expect(skipped.current).toBe(1);
  });

  it('keeps runs without a usable timestamp or path', () => {
    expect(selectRuns([{ id: 1, status: 'completed', path: '.github/workflows/dispatcher.yml' }, { id: 2, status: 'completed', updated_at: '2020-01-01T00:00:00Z' }], opts).selected).toEqual([]);
  });

  it('accepts a path with an @ref suffix', () => {
    const r = run(1, { extra: { path: '.github/workflows/dispatcher.yml@refs/heads/x' } });
    expect(selectRuns([r], opts).selected).toHaveLength(1);
  });
});

describe('listCompletedRuns', () => {
  it('follows Link pagination and asks only for completed runs', async () => {
    const runs = Array.from({ length: 5 }, (_, i) => run(i + 1));
    const api = fakeApi({ 'dispatcher.yml': runs }, { pageSize: 2 });
    const out = await listCompletedRuns('t', REPO, 'dispatcher.yml', deps(api));
    expect(out.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
    expect(api.calls).toHaveLength(3);
    expect(api.calls[0].url).toContain('/repos/o/the-intern/actions/workflows/dispatcher.yml/runs?status=completed&per_page=100');
  });
});

describe('rateLimitWaitMs', () => {
  it('is null for ordinary responses, including a plain 403', () => {
    expect(rateLimitWaitMs(res(200, {}), NOW)).toBeNull();
    expect(rateLimitWaitMs(res(403, {}, { 'x-ratelimit-remaining': '12' }), NOW)).toBeNull();
    expect(rateLimitWaitMs(res(404, {}), NOW)).toBeNull();
  });
  it('honours retry-after and the reset time', () => {
    expect(rateLimitWaitMs(res(429, {}, { 'retry-after': '7' }), NOW)).toBe(7000);
    expect(rateLimitWaitMs(res(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 30) }), NOW)).toBe(31_000);
  });
});

describe('minAgeMinutes', () => {
  it('defaults to 60, takes the setting, and lets the env override', () => {
    expect(minAgeMinutes({}, {})).toBe(60);
    expect(minAgeMinutes({}, { agent_run_min_age_minutes: 120 })).toBe(120);
    expect(minAgeMinutes({ AGENT_RUN_MIN_AGE_MINUTES: '15' }, { agent_run_min_age_minutes: 120 })).toBe(15);
  });
  it('ignores an invalid value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(minAgeMinutes({ AGENT_RUN_MIN_AGE_MINUTES: 'soon' }, { agent_run_min_age_minutes: -5 })).toBe(60);
    warn.mockRestore();
  });
});

describe('cleanup', () => {
  it('deletes old completed runs of allowlisted workflows only, across pages', async () => {
    const api = fakeApi({
      'dispatcher.yml': [run(1), run(2, { ageMs: 10 * 60_000 }), run(3), run(4, { status: 'in_progress', ageMs: 5 * HOUR }), run(5)],
      'nightly-crawl.yml': [run(999, { workflow: 'nightly-crawl.yml' }), run(900, { workflow: 'nightly-crawl.yml', ageMs: 24 * HOUR })],
      'ci.yaml': [run(50, { workflow: 'ci.yaml', ageMs: 99 * HOUR })],
    }, { pageSize: 2 });
    const result = await cleanup(baseEnv, deps(api));
    expect(api.deleted.sort((a, b) => a - b)).toEqual([1, 3, 5, 900]);
    expect(result).toMatchObject({ deleted: 4, failed: 0, listErrors: 0, rateLimited: false, dryRun: false, minAgeMinutes: 60 });
    expect(result.workflows['dispatcher.yml']).toEqual({ found: 5, deleted: 3, failed: 0, kept: 2 });
    expect(result.workflows['nightly-crawl.yml']).toEqual({ found: 2, deleted: 1, failed: 0, kept: 1 });
    // Workflows that never ran (404) are not errors; non-allowlisted ones are never even listed.
    expect(result.workflows['specage.yml']).toEqual({ found: 0, deleted: 0, failed: 0, kept: 0 });
    expect(api.calls.some((c) => c.url.includes('ci.yaml'))).toBe(false);
    expect(Object.keys(result.workflows)).toEqual(CLEAN_WORKFLOWS);
  });

  it('respects DRY_RUN: counts but deletes nothing', async () => {
    const api = fakeApi({ 'dispatcher.yml': [run(1), run(2)] });
    const result = await cleanup({ ...baseEnv, DRY_RUN: 'true' }, deps(api));
    expect(api.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(result).toMatchObject({ dryRun: true, deleted: 2 });
  });

  it('keeps going when single deletions fail, and treats 404 as already gone', async () => {
    const api = fakeApi({ 'dispatcher.yml': [run(1), run(2), run(3), run(4)] }, {
      onDelete: (id) => {
        if (id === 2) return res(500, { message: 'boom' });
        if (id === 3) throw new Error('network');
        if (id === 4) return res(404, { message: 'Not Found' });
        return null;
      },
    });
    const result = await cleanup(baseEnv, deps(api));
    expect(api.deleted).toEqual([1]);
    expect(result.workflows['dispatcher.yml']).toMatchObject({ deleted: 2, failed: 2 });
    expect(result).toMatchObject({ deleted: 2, failed: 2 });
  });

  it('keeps going when one workflow cannot be listed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const api = fakeApi({ 'dispatcher.yml': new Error('x'), 'telegram-session.yml': [run(7, { workflow: 'telegram-session.yml' })] });
    const result = await cleanup(baseEnv, deps(api));
    warn.mockRestore();
    expect(api.deleted).toEqual([7]);
    expect(result.listErrors).toBe(1);
    expect(result.workflows['dispatcher.yml'].error).toMatch(/500/);
  });

  it('waits out a short rate limit and retries', async () => {
    let limited = true;
    const api = fakeApi({ 'dispatcher.yml': [run(1)] }, {
      onDelete: () => {
        if (!limited) return null;
        limited = false;
        return res(429, {}, { 'retry-after': '2' });
      },
    });
    const sleep = vi.fn(async () => {});
    const result = await cleanup(baseEnv, deps(api, { sleep }));
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(api.deleted).toEqual([1]);
    expect(result.rateLimited).toBe(false);
  });

  it('stops early on a long rate limit and reports it', async () => {
    const api = fakeApi({ 'dispatcher.yml': [run(1), run(2), run(3)], 'telegram-session.yml': [run(7, { workflow: 'telegram-session.yml' })] }, {
      onDelete: (id) => (id === 2 ? res(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 3600) }) : null),
    });
    const result = await cleanup(baseEnv, deps(api));
    expect(api.deleted).toEqual([1]);
    expect(result).toMatchObject({ rateLimited: true, deleted: 1, failed: 0 });
  });

  it('uses the configured minimum age', async () => {
    const api = fakeApi({ 'dispatcher.yml': [run(1, { ageMs: 2 * HOUR }), run(2, { ageMs: 4 * HOUR })] });
    await cleanup(baseEnv, deps(api, { settings: { agent_run_min_age_minutes: 180 } }));
    expect(api.deleted).toEqual([2]);
  });

  it('requires a token and repo', async () => {
    await expect(cleanup({}, { settings: {} })).rejects.toThrow(/required/);
  });
});

describe('summary and report', () => {
  it('logs counts per workflow and no run titles or ids', async () => {
    const api = fakeApi({ 'dispatcher.yml': [run(123456), run(2)] });
    const result = await cleanup(baseEnv, deps(api));
    const text = summarize(result);
    expect(text).toMatch(/deleted 2, failed 0/);
    expect(text).toMatch(/dispatcher\.yml: 2 completed, deleted 2, kept 0, failed 0/);
    expect(text).not.toMatch(/private title|123456/);
    expect(JSON.stringify(result)).not.toMatch(/private title|123456/);
  });

  it('main writes the counts file and fails the job on a listing error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-cleanup-'));
    const file = path.join(dir, 'run-cleanup.json');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = process.exitCode;
    try {
      await main({ ...baseEnv, RUN_CLEANUP_FILE: file }, deps(fakeApi({ 'dispatcher.yml': [run(1)] })));
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).deleted).toBe(1);
      expect(process.exitCode).toBe(before);
      await main({ ...baseEnv, RUN_CLEANUP_FILE: file }, deps(fakeApi({ 'dispatcher.yml': new Error('x') })));
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('the crawl report carries the deletion counts', () => {
    const runCleanup = { dryRun: false, deleted: 5, failed: 0, listErrors: 0, rateLimited: false, workflows: { 'dispatcher.yml': { found: 6, deleted: 4, failed: 0, kept: 2 }, 'specage.yml': { found: 0, deleted: 0, failed: 0, kept: 0 }, 'telegram-session.yml': { found: 1, deleted: 1, failed: 0, kept: 0 } } };
    const r = buildReport({ merged: [{ key: 'a/b#1', url: 'u', package: 'x' }], runCleanup }, { date: NOW });
    expect(r.text).toContain('🧹 Agent workflow runs deleted (5)\n- dispatcher: 4\n- telegram-session: 1');
    expect(r.text).not.toContain('specage');
    expect(r.telegram).toContain('🧹 agent runs deleted: 5');
  });

  it('a clean deletion pass alone does not send a report; a failing one does', () => {
    const ok = { deleted: 9, failed: 0, listErrors: 0, rateLimited: false, workflows: {} };
    expect(buildReport({ runCleanup: ok }).shouldSend).toBe(false);
    const bad = buildReport({ runCleanup: { ...ok, failed: 2, workflows: { 'dispatcher.yml': { deleted: 7, failed: 2 } } } });
    expect(bad.shouldSend).toBe(true);
    expect(bad.text).toContain('🧹 Agent workflow runs deleted (9) — 2 failed\n- dispatcher: 7, 2 failed');
    expect(buildReport({ runCleanup: { ...ok, rateLimited: true } }).shouldSend).toBe(true);
    expect(buildReport({}).text).not.toContain('🧹');
  });
});
