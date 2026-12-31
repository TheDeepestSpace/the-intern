import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { baseGithubEnv } from './fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const url = (i) => String(i.url ?? i);
const DISPATCH = 'https://api.github.com/repos/TheDeepestSpace/the-intern/actions/workflows/repo-schedules.yml/dispatches';

function mockGithub({ install = { status: 200, body: { id: 777 } }, dispatch = { status: 204, body: null } } = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const u = url(input);
    if (u.endsWith('/repos/TheDeepestSpace/the-intern/installation')) {
      return new Response(JSON.stringify(install.body), { status: install.status });
    }
    if (u.includes('/app/installations/') && u.endsWith('/access_tokens')) {
      return new Response(JSON.stringify({ token: 'inst-token' }), { status: 201 });
    }
    if (u === DISPATCH) return new Response(dispatch.body, { status: dispatch.status });
    throw new Error(`unexpected fetch ${u}`);
  });
}

describe('scheduled: hourly repo-schedules tick', () => {
  it('fires workflow_dispatch on repo-schedules.yml (main) with an installation token', async () => {
    const spy = mockGithub();
    await worker.scheduled({ cron: '2 * * * *', scheduledTime: Date.now() }, baseGithubEnv(), {});
    const tokenCall = spy.mock.calls.find(([i]) => url(i).endsWith('/access_tokens'));
    expect(url(tokenCall[0])).toBe('https://api.github.com/app/installations/777/access_tokens');
    const call = spy.mock.calls.find(([i]) => url(i) === DISPATCH);
    expect(call).toBeTruthy();
    expect(call[1].method).toBe('POST');
    expect(call[1].headers.Authorization).toBe('Bearer inst-token');
    expect(JSON.parse(call[1].body)).toEqual({ ref: 'main' });
  });

  it('uses AGENT_INFRA_INSTALLATION_ID without looking the installation up', async () => {
    const spy = mockGithub();
    await worker.scheduled({}, baseGithubEnv({ AGENT_INFRA_INSTALLATION_ID: '999' }), {});
    expect(spy.mock.calls.some(([i]) => url(i).endsWith('/installation'))).toBe(false);
    expect(spy.mock.calls.some(([i]) => url(i).endsWith('/app/installations/999/access_tokens'))).toBe(true);
    expect(spy.mock.calls.some(([i]) => url(i) === DISPATCH)).toBe(true);
  });

  it('logs and rethrows a failed dispatch', async () => {
    mockGithub({ dispatch: { status: 403, body: 'Resource not accessible by integration' } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(worker.scheduled({}, baseGithubEnv(), {})).rejects.toThrow(/dispatch failed \(403\)/);
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/repo-schedules tick failed: dispatch failed \(403\): Resource not accessible/));
  });

  it('logs and rethrows when the app is not installed', async () => {
    const spy = mockGithub({ install: { status: 404, body: {} } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(worker.scheduled({}, baseGithubEnv(), {})).rejects.toThrow(/app not installed/);
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/repo-schedules tick failed: app not installed/));
    expect(spy.mock.calls.some(([i]) => url(i) === DISPATCH)).toBe(false);
  });

  it('logs and rethrows when the token mint fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (url(input).endsWith('/access_tokens')) return new Response('bad credentials', { status: 401 });
      throw new Error(`unexpected fetch ${url(input)}`);
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(worker.scheduled({}, baseGithubEnv({ AGENT_INFRA_INSTALLATION_ID: '999' }), {})).rejects.toThrow(/Token mint failed \(401\)/);
    expect(err).toHaveBeenCalled();
  });
});
