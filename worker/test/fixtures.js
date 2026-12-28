import { vi } from 'vitest';
import { createHmac } from 'node:crypto';

export const TEST_WEBHOOK_SECRET = 'test-webhook-secret';
export const TEST_TG_SECRET = 'test-tg-secret';
export const TEST_TG_USER_ID = '555';

// Test-only RSA key pair, unrelated to any real GitHub App. Used to exercise
// the JWT-minting path (mintAppJwt / getInstallationToken) against mocked fetch.
export const TEST_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtJWWRKadsu92N
MFrM24TJKCsWNLW4ve/Wrh9TxxlCytqintPBsURgUhsLLivhvjgweucDg+6OidAq
seOAuwv/QOPILhcfkXjhcx5+ZdWHCjAUYIkJaGF/gJzW8egRDw2d482/1oCUP/Vl
bH86P/YuDjT/UrnWo0yQlbcME66fn3/k3Umuni1P//+3LPCIxWGR/IpiADOJOJGH
eSJcckch3LGQbHlOQbIhdq2bHZr8rw86yB8UET23diCcCsCw5wlyjIfno9GU9JsJ
C3wGJ/sf5H4DwVoy1LzHz2Ecfl5jooIJV3gahSEf7VmlcAS5mlAfY35o2IND6D6D
VV8OK+5NAgMBAAECggEAEwY5DC5K+T1aa6vPS5NSb4sXJ4f1cDiHtItfjCQj/ZJD
W+XeoiQY6Aptcpjen8hM7TVmfPI55nXJpmny83nZ03CCS+7rLH/z4Qr14/EgI90g
iO9NxKJa6sMAuJ9OHn23GHeSFkzPxjo8Jio51SEiVU91+Zh8gdMMfmsXeIoQavT8
Nq1jT5p5TTDXt/i1xC+fBtOHLY2va580Yowih0Nm6eBDIQ3Pwa+E0FwHFeI4pPO0
fG0nQ5Qa+6mTDNilvaOyb8Qu54rVXnh3VPoWejSPBRfe6POF0B+PNUiUmU3FLDGZ
fGfkXnjYYlnUVd2RiwT3QGdyfA+EqTLEeqN/sEGIwwKBgQDlsCm8ibJiIlQ+P20j
px46IAVPDmz4V3uzhYV0bYvenFLi+Vdq3fDEcrVZYxK9eNzZlN+xw8cxxD8bLrIz
xgsXJHU0w75xPWE5iucYIKKE0/unvvveeB0dQwDPhkVx3IxprVUg6iYLP4n6XBF+
bwReTIMaDg9TrlsUxyvTiJbo3wKBgQDA+xSqnFoYa37knfIjfQveoz/81H7U4M/z
wZLMjveJrOGvHauWgxDONkt1y2LmyaZGrzShdBOP2SXTE8dkDX0NE5rPxoqTPzL+
/NanFxi2zh1YqnHsD5C5VzOxala5CeNeY770dKDlcs+gKr6965kOvlgsuOb85d1a
1z9SCzlSUwKBgQCeiDKmcRvwY+VleX2o6AYS9Fr1r+1Ck49L31K3g4zQv3DuPE87
8afmz42f/qPGpw84Fms3VPu9u8gayOYymfS5qm5DVv+xRT4/60GKA6xopa/Cni1V
5e2ibsa2deSkrCc2IW7qYvKTPO3NIZLpg1Kui3zJlP67MVKoSrhTLqmKXQKBgExQ
vqp9rE9t6z+DiqcoI1KHIp3cds++m94cle4ZN6EVYiZ7SEj8SeASrqLFrLXx1rSr
Qtf6bGX9jKy9bKOPhf1u3FEAhfqXCpa17DkltBtOxWIz/VtKCISTDJlDoUoJtAW2
0mQf3yT900fWv5mhmuSut3XwJUCrsm7jImJSl/eLAoGAUeWnlIGXPv9pGjU7jTIV
yy06SFutKxn/h9qYLVmeZSGGVavdZh+V3GG9WJcrJ8OTWrxZhu0vQ5PbtRSNMDGk
Jmh8S78pAwDjEOkUm1OwvuPnTd/FTCfYYSNwYcHQtbpa0Bmb2BtwvRsHI/7QXjC5
x+5cnF2ELJLfKQLUoHHywfw=
-----END PRIVATE KEY-----
`;

export function baseGithubEnv(overrides = {}) {
  return {
    APP_ID: '12345',
    APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
    AGENT_INFRA_OWNER: 'TheDeepestSpace',
    AGENT_INFRA_REPO: 'the-intern',
    CI_FAILURE_DEDUP: createFakeKvNamespace(),
    WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    ALLOWED_USERS: 'alice, TheDeepestSpace, the-intern-bot[bot], someone-else, coderabbitai[bot]',
    ...overrides,
  };
}

// Minimal Map-backed stand-in for the CI_FAILURE_DEDUP Workers KV binding —
// just enough of the {get, put} surface for handleCheckSuite's dedup check.
// Reuse the same instance across calls (e.g. via a shared env object) to
// exercise dedup persisting across separate webhook deliveries.
export function createFakeKvNamespace() {
  const store = new Map();
  const expiry = new Map();
  return {
    // Records each put's expirationTtl; entries lapse once Date.now() passes
    // it, so tests can fake the clock to exercise dedup expiry.
    async get(key) {
      if (expiry.has(key) && Date.now() >= expiry.get(key)) {
        store.delete(key);
        expiry.delete(key);
      }
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value, opts = {}) {
      store.set(key, value);
      if (opts.expirationTtl) expiry.set(key, Date.now() + opts.expirationTtl * 1000);
      else expiry.delete(key);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

export function baseTelegramEnv(overrides = {}) {
  return {
    APP_ID: '12345',
    APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
    AGENT_INFRA_INSTALLATION_ID: '999',
    AGENT_INFRA_OWNER: 'TheDeepestSpace',
    AGENT_INFRA_REPO: 'the-intern',
    TG_WEBHOOK_SECRET: TEST_TG_SECRET,
    ALLOWED_TG_USER_ID: TEST_TG_USER_ID,
    ...overrides,
  };
}

export function githubRequest({ eventType = 'issue_comment', body, headers = {} } = {}) {
  const raw = JSON.stringify(body);
  const signature = 'sha256=' + createHmac('sha256', TEST_WEBHOOK_SECRET).update(raw).digest('hex');
  return new Request('https://example.com/webhook', {
    method: 'POST',
    headers: {
      'X-GitHub-Event': eventType,
      'X-Hub-Signature-256': signature,
      ...headers,
    },
    body: raw,
  });
}

export function telegramRequest({ update, headers = {} } = {}) {
  return new Request('https://example.com/telegram', {
    method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': TEST_TG_SECRET, ...headers },
    body: JSON.stringify(update),
  });
}

// Shared handler for the access-token and dispatch branches used by both
// mockGithubDispatchFlow and mockInstallationLookupAndDispatchFlow below.
// When installationId is set, also serves the installation-id lookup
// (GET /repos/:owner/:repo/installation), used on the Telegram-triggered path.
//
// checkRunsByRef maps a ref (sha) to an array of check-run objects, used to
// serve GET /repos/:owner/:repo/commits/:ref/check-runs for the
// pre-existing-failure guardrail in handleCheckSuite. A ref missing from the
// map serves a 404 (simulating an API hiccup / unknown ref), so the
// guardrail fails open.
//
// checkRunsThrowRefs lists refs whose check-runs lookup should reject the
// fetch() call outright (simulating a network error), rather than resolve
// with a non-2xx response, so the guardrail's try/catch is exercised too.
function githubApiFetchHandler({
  installationId,
  dispatchOk = true,
  pullRequestAuthor,
  pullRequestBaseSha,
  pullRequestHeadRef,
  checkRunsByRef,
  checkRunsThrowRefs = [],
  commitsBySha,
} = {}) {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (
      checkRunsByRef !== undefined &&
      request.method === 'GET' &&
      url.pathname.match(/^\/repos\/.+\/.+\/commits\/.+\/check-runs$/) &&
      checkRunsThrowRefs.includes(decodeURIComponent(url.pathname.split('/').slice(-2, -1)[0]))
    ) {
      throw new TypeError('network error');
    }

    if (commitsBySha !== undefined && request.method === 'GET' && url.pathname.match(/^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+$/)) {
      const commit = commitsBySha[url.pathname.split('/').pop()];
      return commit ? new Response(JSON.stringify(commit), { status: 200 }) : new Response('not found', { status: 404 });
    }

    if (
      installationId !== undefined &&
      request.method === 'GET' &&
      url.pathname.match(/^\/repos\/.+\/.+\/installation$/)
    ) {
      return new Response(JSON.stringify({ id: installationId }), { status: 200 });
    }

    if (
      pullRequestAuthor !== undefined &&
      request.method === 'GET' &&
      url.pathname.match(/^\/repos\/.+\/.+\/pulls\/\d+$/)
    ) {
      const number = Number(url.pathname.split('/').pop());
      return new Response(
        JSON.stringify({
          number,
          user: { login: pullRequestAuthor },
          ...(pullRequestHeadRef !== undefined ? { head: { ref: pullRequestHeadRef } } : {}),
          base: pullRequestBaseSha !== undefined ? { sha: pullRequestBaseSha } : undefined,
        }),
        { status: 200 }
      );
    }

    if (
      checkRunsByRef !== undefined &&
      request.method === 'GET' &&
      url.pathname.match(/^\/repos\/.+\/.+\/commits\/.+\/check-runs$/)
    ) {
      const ref = decodeURIComponent(url.pathname.split('/').slice(-2, -1)[0]);
      const checkRuns = checkRunsByRef[ref];
      if (checkRuns === undefined) {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify({ check_runs: checkRuns }), { status: 200 });
    }

    if (
      request.method === 'POST' &&
      url.pathname.match(/^\/app\/installations\/\d+\/access_tokens$/)
    ) {
      return new Response(JSON.stringify({ token: 'test-installation-token' }), { status: 201 });
    }

    if (request.method === 'POST' && url.pathname.match(/\/repos\/.+\/.+\/dispatches$/)) {
      const { event_type: eventType } = await request.clone().json();
      if (eventType === 'mergeability_watch') {
        return watchDispatchOk ? new Response(null, { status: 204 }) : new Response('nope', { status: 422 });
      }
      return dispatchOk
        ? new Response(null, { status: 204 })
        : new Response('nope', { status: 422 });
    }

    throw new Error(`Unexpected fetch: ${request.method} ${url.pathname}`);
  };
}

// Mocks the two outbound GitHub API calls made once gating passes:
// installation-token mint, then repository_dispatch. Returns a spy so tests
// can assert on the dispatch call's body/headers.
export function mockGithubDispatchFlow({ dispatchOk = true } = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(githubApiFetchHandler({ dispatchOk }));
}

// Like mockGithubDispatchFlow, but also serves the installation-id lookup
// (GET /repos/:owner/:repo/installation) used when AGENT_INFRA_INSTALLATION_ID
// isn't preset, i.e. the Telegram-triggered path.
export function mockInstallationLookupAndDispatchFlow({ installationId = 999, dispatchOk = true } = {}) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(githubApiFetchHandler({ installationId, dispatchOk }));
}

// Mocks the check_suite flow's outbound calls: installation-token mint,
// PR lookup (GET /repos/:owner/:repo/pulls/:number), the pre-existing-failure
// check-runs lookups (GET /repos/:owner/:repo/commits/:ref/check-runs), then
// repository_dispatch. By default the check-runs map is empty for both the
// head and base refs used in checkSuitePayload()'s fixture, i.e. "no failing
// checks" on either side, so the guardrail never blocks the dispatch unless a
// test overrides checkRunsByRef.
export function mockCheckSuiteDispatchFlow({
  pullRequestAuthor = 'the-intern-bot[bot]',
  pullRequestBaseSha = 'base-sha',
  pullRequestHeadRef,
  dispatchOk = true,
  checkRunsByRef = { 'sha-abc123': [], 'base-sha': [] },
  checkRunsThrowRefs = [],
  commitsBySha = {},
} = {}) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      githubApiFetchHandler({
        pullRequestAuthor,
        pullRequestBaseSha,
        pullRequestHeadRef,
        dispatchOk,
        checkRunsByRef,
        checkRunsThrowRefs,
        commitsBySha,
      })
    );
}

// Mocks the push flow's outbound calls: installation-token mint, listing open
// PRs targeting the pushed branch (GET /repos/:owner/:repo/pulls, paginated
// via Link headers when `pulledPages` is set), polling mergeable per PR (GET
// /repos/:owner/:repo/pulls/:number — returning mergeable: null
// `nullPollsBeforeState[number]` times before settling, to exercise the
// retry-past-null path; `pendingMergeableStates[number]` optionally sets a
// non-null mergeable_state on those pending responses, to exercise the case
// where mergeable_state resolves before mergeable does), then
// repository_dispatch for any PR that comes back dirty.
export function mockPushDispatchFlow({
  openPulls = [{ number: 7, user: { login: 'the-intern-bot[bot]' } }],
  pulledPages = null,
  mergeableStates = {},
  nullPollsBeforeState = {},
  pendingMergeableStates = {},
  dispatchOk = true,
  watchDispatchOk = true,
  pullFetchStatus = {},
} = {}) {
  const pollCounts = {};
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname.match(/^\/app\/installations\/\d+\/access_tokens$/)) {
      return new Response(JSON.stringify({ token: 'test-installation-token' }), { status: 201 });
    }

    if (request.method === 'GET' && url.pathname.match(/^\/repos\/.+\/.+\/pulls$/)) {
      if (pulledPages) {
        const page = Number(url.searchParams.get('page') || '1');
        const isLastPage = page >= pulledPages.length;
        let headers;
        if (!isLastPage) {
          const nextUrl = new URL(request.url);
          nextUrl.searchParams.set('page', String(page + 1));
          headers = { Link: `<${nextUrl.toString()}>; rel="next"` };
        }
        return new Response(JSON.stringify(pulledPages[page - 1]), { status: 200, headers });
      }
      return new Response(JSON.stringify(openPulls), { status: 200 });
    }

    if (request.method === 'GET' && url.pathname.match(/^\/repos\/.+\/.+\/pulls\/\d+$/)) {
      const number = Number(url.pathname.split('/').pop());
      if (pullFetchStatus[number]) return new Response('nope', { status: pullFetchStatus[number] });
      pollCounts[number] = (pollCounts[number] || 0) + 1;
      const nullPolls = nullPollsBeforeState[number] || 0;
      const pending = pollCounts[number] <= nullPolls;
      const mergeableState = pending
        ? pendingMergeableStates[number] ?? null
        : mergeableStates[number] ?? null;
      const mergeable = pending ? null : mergeableState === 'dirty' ? false : mergeableState === 'clean' ? true : null;
      return new Response(JSON.stringify({ number, mergeable, mergeable_state: mergeableState, head: { sha: 'a'.repeat(40) } }), {
        status: 200,
      });
    }

    if (request.method === 'POST' && url.pathname.match(/\/repos\/.+\/.+\/dispatches$/)) {
      const { event_type: eventType } = await request.clone().json();
      if (eventType === 'mergeability_watch') {
        return watchDispatchOk ? new Response(null, { status: 204 }) : new Response('nope', { status: 422 });
      }
      return dispatchOk
        ? new Response(null, { status: 204 })
        : new Response('nope', { status: 422 });
    }

    throw new Error(`Unexpected fetch: ${request.method} ${url.pathname}`);
  });
}
