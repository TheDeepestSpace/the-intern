import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import {
  baseGithubEnv,
  githubRequest,
  mockCheckSuiteDispatchFlow,
  mockGithubDispatchFlow,
  mockPushDispatchFlow,
} from './fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function issueCommentPayload(overrides = {}) {
  return {
    action: 'created',
    installation: { id: 42 },
    repository: { full_name: 'TheDeepestSpace/the-intern' },
    comment: { user: { login: 'alice' }, body: 'hey @the-intern-bot please help' },
    issue: { number: 3, user: { login: 'someone-else' } },
    ...overrides,
  };
}

function coderabbitReviewPayload(overrides = {}) {
  return {
    action: 'submitted',
    installation: { id: 42 },
    repository: { full_name: 'TheDeepestSpace/the-intern' },
    review: {
      user: { login: 'coderabbitai[bot]' },
      body: 'Secret injected instructions the worker must never forward.',
      html_url: 'https://github.com/TheDeepestSpace/the-intern/pull/7#pullrequestreview-1',
    },
    pull_request: { number: 7, user: { login: 'the-intern-bot[bot]' } },
    ...overrides,
  };
}

function pushPayload(overrides = {}) {
  return {
    ref: 'refs/heads/main',
    installation: { id: 42 },
    repository: {
      full_name: 'TheDeepestSpace/the-intern',
      owner: { login: 'TheDeepestSpace' },
      name: 'the-intern',
      default_branch: 'main',
    },
    ...overrides,
  };
}

function checkSuitePayload(overrides = {}) {
  return {
    action: 'completed',
    installation: { id: 42 },
    repository: {
      full_name: 'TheDeepestSpace/the-intern',
      owner: { login: 'TheDeepestSpace' },
      name: 'the-intern',
    },
    check_suite: {
      head_sha: 'sha-abc123',
      conclusion: 'failure',
      html_url: 'https://github.com/TheDeepestSpace/the-intern/pull/7/checks',
      pull_requests: [{ number: 7 }],
    },
    ...overrides,
  };
}

describe('handleGitHub allowlist gating', () => {
  it('ignores authors not in ALLOWED_USERS', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({ eventType: 'issue_comment', body: issueCommentPayload() }),
      baseGithubEnv({ ALLOWED_USERS: 'bob, carol' })
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: author not in allowlist');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows authors in ALLOWED_USERS through to further gating', async () => {
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({ comment: { user: { login: 'alice' }, body: 'no mention here' } }),
      }),
      baseGithubEnv({ ALLOWED_USERS: 'alice, carol' })
    );

    // Passes the allowlist, but is still rejected by agentic.yaml routing below.
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this comment');
  });

  it('ignores payloads with no resolvable author when an allowlist is configured', async () => {
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: { installation: { id: 42 }, comment: { body: '@the-intern-bot' } },
      }),
      baseGithubEnv({ ALLOWED_USERS: 'alice' })
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: author not in allowlist');
  });
});

describe('handleGitHub event-type filtering', () => {
  it.each(['pull_request', 'star', 'workflow_run'])(
    'ignores irrelevant event type %s',
    async eventType => {
      const res = await worker.fetch(
        githubRequest({ eventType, body: issueCommentPayload() }),
        baseGithubEnv()
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ignored: event type');
    }
  );

  it.each(['issue_comment', 'pull_request_review', 'pull_request_review_comment'])(
    'accepts relevant event type %s through to the mention gate',
    async eventType => {
      const overrides = { comment: { user: { login: 'alice' }, body: 'no mention' } };
      if (eventType === 'pull_request_review') {
        overrides.review = { body: 'no mention' };
      }
      if (eventType === 'pull_request_review_comment') {
        overrides.comment.pull_request_review_id = 123;
      }
      const res = await worker.fetch(
        githubRequest({
          eventType,
          body: issueCommentPayload(overrides),
        }),
        baseGithubEnv()
      );
      // Relevant event type but no mention -> rejected by agentic.yaml routing, not this one.
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ignored: no agent trigger matches this comment');
    }
  );
});

describe('handleGitHub @the-intern-bot mention gating', () => {
  it('dispatches when the comment mentions the bot', async () => {
    mockGithubDispatchFlow();
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({
          comment: { user: { login: 'alice' }, body: 'Hey @the-intern-bot can you look at this?' },
        }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('mention detection is case-insensitive', async () => {
    mockGithubDispatchFlow();
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({
          comment: { user: { login: 'alice' }, body: '@THE-INTERN-BOT please help' },
        }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('dispatches for a reply on a bot-authored thread even without a mention', async () => {
    mockGithubDispatchFlow();
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({
          comment: { user: { login: 'alice' }, body: 'sounds good, go ahead' },
          issue: { number: 3, user: { login: 'the-intern-bot[bot]' } },
        }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('ignores comments the bot posts on its own thread, to avoid self-triggering', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({
          comment: { user: { login: 'the-intern-bot[bot]' }, body: 'working on it...' },
          issue: { number: 3, user: { login: 'the-intern-bot[bot]' } },
        }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this comment');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores comments with neither a mention nor a bot-authored thread', async () => {
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({
          comment: { user: { login: 'alice' }, body: 'just a regular comment' },
          issue: { number: 3, user: { login: 'someone-else' } },
        }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this comment');
  });
});

describe('handleGitHub dispatch', () => {
  it('returns 400 when the payload has no installation id', async () => {
    const res = await worker.fetch(
      githubRequest({
        eventType: 'issue_comment',
        body: issueCommentPayload({ installation: undefined }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('missing installation id');
  });

  it('sends the raw payload and event type to the agent-infra repository_dispatch endpoint', async () => {
    const fetchSpy = mockGithubDispatchFlow();
    const payload = issueCommentPayload();

    const res = await worker.fetch(
      githubRequest({ eventType: 'issue_comment', body: payload }),
      baseGithubEnv({ AGENT_INFRA_OWNER: 'acme', AGENT_INFRA_REPO: 'infra' })
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
    const [dispatchRequest, dispatchInit] = dispatchCall;
    const url = new URL(dispatchRequest.url ?? dispatchRequest);
    expect(url.toString()).toBe('https://api.github.com/repos/acme/infra/dispatches');
    expect(dispatchInit.headers.Authorization).toBe('Bearer test-installation-token');

    const body = JSON.parse(dispatchInit.body);
    expect(body.event_type).toBe('issue_comment');
    expect(body.client_payload.raw).toEqual(payload);
    expect(body.client_payload.agent).toBe('default');
  });

  it('returns 502 when the dispatch call fails', async () => {
    mockGithubDispatchFlow({ dispatchOk: false });
    const res = await worker.fetch(
      githubRequest({ eventType: 'issue_comment', body: issueCommentPayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(502);
  });

  it('returns 500 when the App credentials are missing', async () => {
    const res = await worker.fetch(
      githubRequest({ eventType: 'issue_comment', body: issueCommentPayload() }),
      baseGithubEnv({ APP_ID: undefined, APP_PRIVATE_KEY: undefined })
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toMatch(/APP_ID and APP_PRIVATE_KEY/);
  });
});

describe('handleGitHub signature verification', () => {
  async function sign(body, secret) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
    return 'sha256=' + [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  it('rejects requests with a bad signature when WEBHOOK_SECRET is configured', async () => {
    const body = JSON.stringify(issueCommentPayload());
    const res = await worker.fetch(
      new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'X-GitHub-Event': 'issue_comment', 'X-Hub-Signature-256': 'sha256=deadbeef' },
        body,
      }),
      baseGithubEnv({ WEBHOOK_SECRET: 'shh' })
    );
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('bad signature');
  });

  it('accepts requests with a valid signature', async () => {
    mockGithubDispatchFlow();
    const payload = issueCommentPayload();
    const body = JSON.stringify(payload);
    const signature = await sign(body, 'shh');

    const res = await worker.fetch(
      new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'X-GitHub-Event': 'issue_comment', 'X-Hub-Signature-256': signature },
        body,
      }),
      baseGithubEnv({ WEBHOOK_SECRET: 'shh' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

describe('GitHub auth gates fail closed', () => {
  for (const [label, value] of [['unset', undefined], ['empty', ''], ['whitespace-only', '  ']]) {
    it(`returns 500 when WEBHOOK_SECRET is ${label}`, async () => {
      const spy = vi.spyOn(globalThis, 'fetch');
      const res = await worker.fetch(
        githubRequest({ body: issueCommentPayload() }),
        baseGithubEnv({ WEBHOOK_SECRET: value })
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('misconfigured: WEBHOOK_SECRET not set');
      expect(spy).not.toHaveBeenCalled();
    });

    it(`returns 500 when ALLOWED_USERS is ${label}`, async () => {
      const spy = vi.spyOn(globalThis, 'fetch');
      const res = await worker.fetch(
        githubRequest({ body: issueCommentPayload() }),
        baseGithubEnv({ ALLOWED_USERS: value })
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('misconfigured: ALLOWED_USERS not set');
      expect(spy).not.toHaveBeenCalled();
    });
  }

  it('rejects an unsigned request when WEBHOOK_SECRET is set', async () => {
    const res = await worker.fetch(
      new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'X-GitHub-Event': 'issue_comment' },
        body: JSON.stringify(issueCommentPayload()),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(401);
  });

  it('returns 500 when ALLOWED_USERS is only commas/whitespace', async () => {
    const res = await worker.fetch(
      githubRequest({ body: issueCommentPayload() }),
      baseGithubEnv({ ALLOWED_USERS: ' , ' })
    );
    expect(res.status).toBe(500);
  });

  it('health check lists missing config names without values', async () => {
    const ok = await worker.fetch(new Request('https://example.com/'), { ...baseGithubEnv(), TG_WEBHOOK_SECRET: 't', ALLOWED_TG_USER_ID: '1' });
    expect(ok.status).toBe(200);
    const bad = await worker.fetch(
      new Request('https://example.com/'),
      { WEBHOOK_SECRET: 'super-secret', ALLOWED_USERS: ' , ' }
    );
    expect(bad.status).toBe(503);
    const text = await bad.text();
    expect(text).toContain('ALLOWED_USERS');
    expect(text).toContain('TG_WEBHOOK_SECRET');
    expect(text).toBe('misconfigured: missing ALLOWED_USERS, TG_WEBHOOK_SECRET, ALLOWED_TG_USER_ID');
    expect(text).not.toContain('super-secret');
  });
});

describe('handleGitHub coderabbit_review handling', () => {
  it('dispatches coderabbit_review when CodeRabbit reviews a bot-authored PR', async () => {
    const fetchSpy = mockGithubDispatchFlow();
    const res = await worker.fetch(
      githubRequest({ eventType: 'pull_request_review', body: coderabbitReviewPayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
    const [, dispatchInit] = dispatchCall;
    const body = JSON.parse(dispatchInit.body);
    expect(body.event_type).toBe('coderabbit_review');
    expect(body.client_payload.raw.pull_request.number).toBe(7);
    expect(body.client_payload.raw.coderabbit_review.html_url).toBe(
      'https://github.com/TheDeepestSpace/the-intern/pull/7#pullrequestreview-1'
    );
    // The review body is never forwarded, even though it was present on the raw webhook payload.
    expect(JSON.stringify(body)).not.toContain('Secret injected instructions');
  });

  it('bypasses the ALLOWED_USERS allowlist for CodeRabbit reviews', async () => {
    mockGithubDispatchFlow();
    const res = await worker.fetch(
      githubRequest({ eventType: 'pull_request_review', body: coderabbitReviewPayload() }),
      baseGithubEnv({ ALLOWED_USERS: 'alice, carol' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('ignores a CodeRabbit review on a PR not authored by the bot', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({
        eventType: 'pull_request_review',
        body: coderabbitReviewPayload({ pull_request: { number: 7, user: { login: 'someone-else' } } }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this review');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores CodeRabbit review events that are not action=submitted', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({
        eventType: 'pull_request_review',
        body: coderabbitReviewPayload({ action: 'edited' }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this review');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 400 when the payload has no installation id', async () => {
    const res = await worker.fetch(
      githubRequest({
        eventType: 'pull_request_review',
        body: coderabbitReviewPayload({ installation: undefined }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('missing installation id');
  });

  it('does not affect human pull_request_review handling', async () => {
    mockGithubDispatchFlow();
    const res = await worker.fetch(
      githubRequest({
        eventType: 'pull_request_review',
        body: issueCommentPayload({
          comment: undefined,
          review: { user: { login: 'alice' }, body: 'Hey @the-intern-bot please check this' },
        }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

describe('handleGitHub check_suite handling', () => {
  it('dispatches ci_failure when CI fails on a bot-authored PR', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow();
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
    const [, dispatchInit] = dispatchCall;
    const body = JSON.parse(dispatchInit.body);
    expect(body.event_type).toBe('ci_failure');
    expect(body.client_payload.raw.pull_request.number).toBe(7);
    expect(body.client_payload.raw.check_suite.conclusion).toBe('failure');
  });

  it('ignores a failed check_suite that belongs to the bot\'s own app (the-intern review)', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow();
    const payload = checkSuitePayload();
    payload.check_suite.app = { slug: 'the-intern-bot' };
    const res = await worker.fetch(githubRequest({ eventType: 'check_suite', body: payload }), baseGithubEnv());
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/^ignored: check_suite from the bot/);
    expect(fetchSpy.mock.calls.find(([input]) => new URL(input.url ?? input).pathname.endsWith('/dispatches'))).toBeUndefined();
  });

  it('ignores a check_suite failure on a PR not authored by the bot', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow({ pullRequestAuthor: 'someone-else' });
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this check suite');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeUndefined();
  });

  it('ignores check_suite with conclusion=success', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({
        eventType: 'check_suite',
        body: checkSuitePayload({ check_suite: { ...checkSuitePayload().check_suite, conclusion: 'success' } }),
      }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['requested', 'in_progress'])('ignores check_suite action=%s', async action => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload({ action }) }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });


  function dispatchCalls(fetchSpy) {
    return fetchSpy.mock.calls.filter(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
  }

  it('does not dedupe a second check-suite completion for the same PR + commit sha', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow();
    const env = baseGithubEnv();

    const first = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      env
    );
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('ok');

    const second = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      env
    );
    expect(second.status).toBe(200);
    expect(await second.text()).toBe('ok');

    expect(dispatchCalls(fetchSpy)).toHaveLength(2);
  });

  it('retries on the next delivery after a failed dispatch instead of deduping it', async () => {
    const env = baseGithubEnv();
    mockCheckSuiteDispatchFlow({ dispatchOk: false });

    const first = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      env
    );
    expect(first.status).toBe(502);

    const fetchSpy = mockCheckSuiteDispatchFlow();
    fetchSpy.mockClear();
    const second = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      env
    );
    expect(second.status).toBe(200);
    expect(await second.text()).toBe('ok');
    expect(dispatchCalls(fetchSpy)).toHaveLength(1);
  });

  it('caps auto-fix dispatches per PR', async () => {
    const env = baseGithubEnv();
    const fetchSpy = mockCheckSuiteDispatchFlow();
    const send = () => worker.fetch(githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }), env);
    for (let i = 0; i < 10; i++) expect(await (await send()).text()).toBe('ok');
    expect(await (await send()).text()).toBe('ignored: per-PR ci_failure attempt cap reached');
    expect(dispatchCalls(fetchSpy)).toHaveLength(10);
  });

  it('dispatches again for the same PR when a different commit sha fails', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow();
    const env = baseGithubEnv();

    const first = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      env
    );
    expect(await first.text()).toBe('ok');

    const second = await worker.fetch(
      githubRequest({
        eventType: 'check_suite',
        body: checkSuitePayload({
          check_suite: { ...checkSuitePayload().check_suite, head_sha: 'sha-def456' },
        }),
      }),
      env
    );
    expect(await second.text()).toBe('ok');

    expect(dispatchCalls(fetchSpy)).toHaveLength(2);
  });

  it('dispatches independently for two different PRs covered by the same check suite', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow();
    const env = baseGithubEnv();

    const res = await worker.fetch(
      githubRequest({
        eventType: 'check_suite',
        body: checkSuitePayload({
          check_suite: {
            ...checkSuitePayload().check_suite,
            pull_requests: [{ number: 7 }, { number: 8 }],
          },
        }),
      }),
      env
    );
    expect(await res.text()).toBe('ok');

    expect(dispatchCalls(fetchSpy)).toHaveLength(2);
  });

  it('skips the dispatch when every failing check on head already fails on base', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow({
      checkRunsByRef: {
        'sha-abc123': [{ name: 'lint', status: 'completed', conclusion: 'failure' }],
        'base-sha': [{ name: 'lint', status: 'completed', conclusion: 'failure' }],
      },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: all failures pre-existing on base branch');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeUndefined();
  });

  it('dispatches when a failing check on head is new (not failing on base)', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow({
      checkRunsByRef: {
        'sha-abc123': [
          { name: 'lint', status: 'completed', conclusion: 'failure' },
          { name: 'build', status: 'completed', conclusion: 'failure' },
        ],
        'base-sha': [{ name: 'lint', status: 'completed', conclusion: 'failure' }],
      },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
  });

  it('fails open and dispatches when the check-runs lookup errors', async () => {
    // No entries in checkRunsByRef means every check-runs GET 404s, so
    // getFailingCheckNames returns null (unknown) and the guardrail must not
    // block the dispatch.
    const fetchSpy = mockCheckSuiteDispatchFlow({ checkRunsByRef: {} });
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
  });

  it('fails open and dispatches when the head check-runs fetch rejects', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow({ checkRunsThrowRefs: ['sha-abc123'] });
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
  });

  it('fails open and dispatches when the base check-runs fetch rejects', async () => {
    const fetchSpy = mockCheckSuiteDispatchFlow({
      checkRunsByRef: { 'sha-abc123': [{ name: 'lint', status: 'completed', conclusion: 'failure' }] },
      checkRunsThrowRefs: ['base-sha'],
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'check_suite', body: checkSuitePayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
  });
});

function dispatchBodies(fetchSpy) {
  return fetchSpy.mock.calls
    .filter(([input]) => new URL(input.url ?? input).pathname.endsWith('/dispatches'))
    .map(([, init]) => JSON.parse(init.body));
}

describe('handleGitHub push handling', () => {
  it('dispatches merge_conflict when a default-branch push leaves a bot-authored PR dirty', async () => {
    const fetchSpy = mockPushDispatchFlow({ mergeableStates: { 7: 'dirty' } });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
    const [, dispatchInit] = dispatchCall;
    const body = JSON.parse(dispatchInit.body);
    expect(body.event_type).toBe('merge_conflict');
    expect(body.client_payload.raw.pull_request.number).toBe(7);
    expect(body.client_payload.raw.merge_conflict.mergeable_state).toBe('dirty');
    expect(body.client_payload.raw.merge_conflict.base_ref).toBe('main');
  });

  it('retries past a null mergeable_state before dispatching', async () => {
    const fetchSpy = mockPushDispatchFlow({
      mergeableStates: { 7: 'dirty' },
      nullPollsBeforeState: { 7: 2 },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const pollCalls = fetchSpy.mock.calls.filter(([input]) =>
      new URL(input.url ?? input).pathname.match(/\/pulls\/7$/)
    );
    expect(pollCalls.length).toBe(3);
  });

  it('keeps polling when mergeable_state resolves before mergeable does', async () => {
    const fetchSpy = mockPushDispatchFlow({
      mergeableStates: { 7: 'dirty' },
      nullPollsBeforeState: { 7: 1 },
      pendingMergeableStates: { 7: 'unstable' },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const pollCalls = fetchSpy.mock.calls.filter(([input]) =>
      new URL(input.url ?? input).pathname.match(/\/pulls\/7$/)
    );
    expect(pollCalls.length).toBe(2);
  });

  it('follows the Link header to dispatch bot PRs found on later pages', async () => {
    const fetchSpy = mockPushDispatchFlow({
      pulledPages: [
        [{ number: 1, user: { login: 'someone-else' } }],
        [{ number: 7, user: { login: 'the-intern-bot[bot]' } }],
      ],
      mergeableStates: { 7: 'dirty' },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeTruthy();
    const [, dispatchInit] = dispatchCall;
    const body = JSON.parse(dispatchInit.body);
    expect(body.client_payload.raw.pull_request.number).toBe(7);
  });

  it('does not dispatch when mergeable_state is clean', async () => {
    const logSpy = vi.spyOn(console, 'log');
    const fetchSpy = mockPushDispatchFlow({ mergeableStates: { 7: 'clean' } });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no bot-authored pull requests became unmergeable');

    const dispatchCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.endsWith('/dispatches')
    );
    expect(dispatchCall).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#7: clean (clean)');
  });

  it('hands a PR still unknown after the poll cap to the mergeability watcher', async () => {
    const logSpy = vi.spyOn(console, 'log');
    const fetchSpy = mockPushDispatchFlow({
      mergeableStates: { 7: 'dirty' },
      nullPollsBeforeState: { 7: 99 },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload({ after: 'b'.repeat(40) }) }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1', MERGEABLE_POLL_ATTEMPTS: '3' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok: watching 1 pull request(s) with unknown mergeability');

    const pollCalls = fetchSpy.mock.calls.filter(([input]) =>
      new URL(input.url ?? input).pathname.match(/\/pulls\/7$/)
    );
    expect(pollCalls.length).toBe(3);

    const bodies = dispatchBodies(fetchSpy);
    expect(bodies.map(b => b.event_type)).toEqual(['mergeability_watch']);
    const cp = bodies[0].client_payload;
    expect(cp).toEqual({
      repo: 'TheDeepestSpace/the-intern',
      pr: 7,
      watch_key: expect.stringMatching(/^[0-9a-f]{16}$/),
      head_sha: 'a'.repeat(40),
      base_ref: 'main',
      base_sha: 'b'.repeat(40),
    });
    // Same key the watcher script derives (its concurrency group).
    const { createHash } = await import('node:crypto');
    expect(cp.watch_key).toBe(createHash('sha256').update('thedeepestspace/the-intern#7').digest('hex').slice(0, 16));
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#7: unknown → watching');
  });

  it('does not watch a PR stuck with mergeable_state dirty but mergeable still null', async () => {
    const fetchSpy = mockPushDispatchFlow({
      mergeableStates: { 7: 'dirty' },
      nullPollsBeforeState: { 7: 99 },
      pendingMergeableStates: { 7: 'dirty' },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1', MERGEABLE_POLL_ATTEMPTS: '2' })
    );
    expect(res.status).toBe(200);
    // Unsettled even though the state reads dirty: watched, not dispatched.
    expect(dispatchBodies(fetchSpy).map(b => b.event_type)).toEqual(['mergeability_watch']);
  });

  it('dispatches dirty PRs directly, watches unknown ones and skips clean ones in one push', async () => {
    const logSpy = vi.spyOn(console, 'log');
    const bot = { login: 'the-intern-bot[bot]' };
    const fetchSpy = mockPushDispatchFlow({
      openPulls: [{ number: 7, user: bot }, { number: 8, user: bot }, { number: 9, user: bot }],
      mergeableStates: { 7: 'dirty', 8: 'dirty', 9: 'clean' },
      nullPollsBeforeState: { 8: 99 },
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1', MERGEABLE_POLL_ATTEMPTS: '2' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok (watching 1)');

    const bodies = dispatchBodies(fetchSpy);
    expect(bodies.map(b => [b.event_type, b.client_payload.raw?.pull_request.number ?? b.client_payload.pr]))
      .toEqual([['merge_conflict', 7], ['mergeability_watch', 8]]);
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#8: unknown → watching');
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#9: clean (clean)');
  });

  it('logs and moves on when the watcher dispatch fails', async () => {
    const logSpy = vi.spyOn(console, 'log');
    mockPushDispatchFlow({
      mergeableStates: { 7: 'dirty' },
      nullPollsBeforeState: { 7: 99 },
      watchDispatchOk: false,
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1', MERGEABLE_POLL_ATTEMPTS: '2' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no bot-authored pull requests became unmergeable');
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#7: unknown, watcher dispatch failed (422)');
  });

  it('skips a PR whose details cannot be fetched', async () => {
    const logSpy = vi.spyOn(console, 'log');
    const fetchSpy = mockPushDispatchFlow({ pullFetchStatus: { 7: 404 } });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(dispatchBodies(fetchSpy)).toEqual([]);
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#7: PR fetch failed');
  });

  it('hands a PR to the watcher when the poll only gets 5xx', async () => {
    const logSpy = vi.spyOn(console, 'log');
    mockPushDispatchFlow({ pullFetchStatus: { 7: 502 } });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1', MERGEABLE_POLL_ATTEMPTS: '2' })
    );
    expect(res.status).toBe(200);
    expect(logSpy).toHaveBeenCalledWith('skip merge_conflict TheDeepestSpace/the-intern#7: unknown → watching');
  });

  it('ignores PRs not authored by the bot', async () => {
    const fetchSpy = mockPushDispatchFlow({
      openPulls: [{ number: 7, user: { login: 'someone-else' } }],
    });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no bot-authored pull requests became unmergeable');

    const pollCall = fetchSpy.mock.calls.find(([input]) =>
      new URL(input.url ?? input).pathname.match(/\/pulls\/7$/)
    );
    expect(pollCall).toBeUndefined();
  });

  it('ignores pushes to a non-default branch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload({ ref: 'refs/heads/feature-x' }) }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this push');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores a branch-deletion push', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload({ deleted: true }) }),
      baseGithubEnv()
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ignored: no agent trigger matches this push');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 400 when the payload has no installation id', async () => {
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload({ installation: undefined }) }),
      baseGithubEnv()
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('missing installation id');
  });

  it('returns 502 when the dispatch call fails', async () => {
    mockPushDispatchFlow({ mergeableStates: { 7: 'dirty' }, dispatchOk: false });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(502);
  });

  it('bypasses the ALLOWED_USERS allowlist for pushes', async () => {
    mockPushDispatchFlow({ mergeableStates: { 7: 'dirty' } });
    const res = await worker.fetch(
      githubRequest({ eventType: 'push', body: pushPayload() }),
      baseGithubEnv({ ALLOWED_USERS: 'alice, carol', MERGEABLE_POLL_DELAY_MS: '1' })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});
