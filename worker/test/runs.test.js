import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { baseGithubEnv } from './fixtures.js';

// POST /runs: the shared max_runs_per_hour counter the mergeability watcher
// reserves against (scripts/mergeability-watch.js reserveRun).
const SECRET = 'runs-secret';
const hourKey = (agent) => `runs:${agent}:${Math.floor(Date.now() / 3600000)}`;

function raw(overrides = {}) {
  return {
    repository: { full_name: 'TheDeepestSpace/widgets', name: 'widgets', owner: { login: 'TheDeepestSpace' }, default_branch: 'main' },
    pull_request: {
      number: 7,
      user: { login: 'the-intern-bot[bot]' },
      head: { ref: 'fix/thing', sha: 'a'.repeat(40) },
      base: { ref: 'main' },
      mergeable_state: 'dirty',
    },
    installation: { id: 99 },
    merge_conflict: { mergeable_state: 'dirty', base_ref: 'main' },
    ...overrides,
  };
}

function runsRequest(body, { secret = SECRET, signature } = {}) {
  const text = JSON.stringify(body);
  const sig = signature ?? `sha256=${crypto.createHmac('sha256', secret).update(text).digest('hex')}`;
  return new Request('https://worker.test/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Intern-Signature-256': sig },
    body: text,
  });
}

const reserve = (extra = {}) => ({ op: 'reserve', ts: Date.now(), event_type: 'merge_conflict', raw: raw(), ...extra });

describe('POST /runs', () => {
  it('reserves against the same KV counter the worker uses for its own dispatches', async () => {
    const env = baseGithubEnv({ RUNS_SECRET: SECRET });
    // Agent defaults: max_runs_per_hour 20; 19 direct worker runs this hour.
    await env.CI_FAILURE_DEDUP.put(hourKey('conflict_fixer'), '19');
    let res = await worker.fetch(runsRequest(reserve()), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ allowed: true, agent: 'conflict_fixer', count: 20, limit: 20 });
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('20');

    res = await worker.fetch(runsRequest(reserve()), env);
    expect(await res.json()).toMatchObject({ allowed: false, agent: 'conflict_fixer', count: 20 });
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('20');
  });

  it('release undoes one reservation', async () => {
    const env = baseGithubEnv({ RUNS_SECRET: SECRET });
    await worker.fetch(runsRequest(reserve()), env);
    const res = await worker.fetch(runsRequest(reserve({ op: 'release' })), env);
    expect(await res.json()).toMatchObject({ released: true, count: 0 });
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('0');
  });

  it('routes the agent from the event, not the caller', async () => {
    const env = baseGithubEnv({ RUNS_SECRET: SECRET });
    const specage = raw();
    specage.pull_request.head.ref = 'specage/x';
    const res = await worker.fetch(runsRequest(reserve({ raw: specage, agent: 'conflict_fixer' })), env);
    expect(await res.json()).toMatchObject({ allowed: true, agent: 'conflict_fixer_specage' });

    const other = raw();
    other.pull_request.user.login = 'someone-else';
    const denied = await worker.fetch(runsRequest(reserve({ raw: other })), env);
    expect(await denied.json()).toMatchObject({ allowed: false, agent: null });
  });

  it('rejects bad signatures, stale timestamps and unknown ops/events', async () => {
    const env = baseGithubEnv({ RUNS_SECRET: SECRET });
    expect((await worker.fetch(runsRequest(reserve(), { secret: 'wrong' }), env)).status).toBe(401);
    expect((await worker.fetch(runsRequest(reserve(), { signature: '' }), env)).status).toBe(401);
    expect((await worker.fetch(runsRequest(reserve({ ts: Date.now() - 10 * 60 * 1000 })), env)).status).toBe(400);
    expect((await worker.fetch(runsRequest(reserve({ ts: undefined })), env)).status).toBe(400);
    expect((await worker.fetch(runsRequest(reserve({ op: 'set' })), env)).status).toBe(400);
    expect((await worker.fetch(runsRequest(reserve({ event_type: 'ci_failure' })), env)).status).toBe(400);
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBeNull();
  });

  it('fails closed without RUNS_SECRET, and never accepts the webhook secret', async () => {
    const env = baseGithubEnv();
    expect((await worker.fetch(runsRequest(reserve()), env)).status).toBe(500);
    const withSecret = baseGithubEnv({ RUNS_SECRET: SECRET });
    expect((await worker.fetch(runsRequest(reserve(), { secret: withSecret.WEBHOOK_SECRET }), withSecret)).status).toBe(401);
  });
});
