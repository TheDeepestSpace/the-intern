import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { OIDC_ISSUER, OIDC_JWKS_URL, RUNS_WORKFLOW_REF, resetOidcCache } from '../src/oidc.js';
import { baseGithubEnv } from './fixtures.js';

// POST /runs: the shared max_runs_per_hour counter the mergeability watcher
// reserves against (scripts/mergeability-watch.js reserveRun), authenticated
// with a GitHub Actions OIDC token. A locally generated RSA key pair stands in
// for GitHub's signing key, served from a mocked JWKS.
const hourKey = (agent) => `runs:${agent}:${Math.floor(Date.now() / 3600000)}`;
const KID = 'test-kid';
const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64json = (o) => b64url(enc.encode(JSON.stringify(o)));

let signingKey;
let otherKey;
let publicJwk;
let jwksFetches;

beforeAll(async () => {
  const gen = () => crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pair = await gen();
  signingKey = pair.privateKey;
  otherKey = (await gen()).privateKey;
  publicJwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: KID, use: 'sig', alg: 'RS256' };
});

beforeEach(() => {
  resetOidcCache();
  jwksFetches = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === OIDC_JWKS_URL) {
      jwksFetches++;
      return Response.json({ keys: [publicJwk] });
    }
    return new Response('unexpected fetch', { status: 599 });
  });
});

afterEach(() => vi.restoreAllMocks());

function claims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: OIDC_ISSUER,
    aud: 'the-intern-runs',
    sub: 'repo:TheDeepestSpace/the-intern:ref:refs/heads/main',
    iat: now - 5,
    nbf: now - 5,
    exp: now + 300,
    repository: 'TheDeepestSpace/the-intern',
    repository_id: '1311536179',
    repository_owner: 'TheDeepestSpace',
    ref: 'refs/heads/main',
    workflow_ref: RUNS_WORKFLOW_REF,
    job_workflow_ref: RUNS_WORKFLOW_REF,
    event_name: 'repository_dispatch',
    run_id: '1001',
    run_attempt: '1',
    ...overrides,
  };
}

async function jwt({ claims: c = claims(), header = {}, key = signingKey } = {}) {
  const h = b64json({ alg: 'RS256', typ: 'JWT', kid: KID, ...header });
  const p = b64json(c);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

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

async function runsRequest(body, { token, authorization } = {}) {
  const auth = authorization ?? `Bearer ${token ?? (await jwt())}`;
  return new Request('https://worker.test/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: auth }) },
    body: JSON.stringify(body),
  });
}

const reserve = (extra = {}) => ({ op: 'reserve', ts: Date.now(), event_type: 'merge_conflict', raw: raw(), ...extra });
const release = () => reserve({ op: 'release' });
const runToken = (runId) => jwt({ claims: claims({ run_id: String(runId) }) });
const status = async (env, opts) => (await worker.fetch(await runsRequest(reserve(), opts), env)).status;

describe('POST /runs', () => {
  it('reserves against the same KV counter the worker uses for its own dispatches', async () => {
    const env = baseGithubEnv();
    // Agent defaults: max_runs_per_hour 20; 19 direct worker runs this hour.
    await env.CI_FAILURE_DEDUP.put(hourKey('conflict_fixer'), '19');
    let res = await worker.fetch(await runsRequest(reserve(), { token: await runToken(1) }), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ allowed: true, agent: 'conflict_fixer', count: 20, limit: 20 });
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('20');

    res = await worker.fetch(await runsRequest(reserve(), { token: await runToken(2) }), env);
    expect(await res.json()).toMatchObject({ allowed: false, agent: 'conflict_fixer', count: 20 });
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('20');
  });

  it('release undoes the run\'s own reservation', async () => {
    const env = baseGithubEnv();
    await worker.fetch(await runsRequest(reserve()), env);
    const res = await worker.fetch(await runsRequest(release()), env);
    expect(await res.json()).toMatchObject({ released: true, count: 0 });
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('0');
  });

  it('allows one reserve and one release per run, so a leaked token cannot drain or refund slots', async () => {
    const env = baseGithubEnv();
    expect((await worker.fetch(await runsRequest(reserve()), env)).status).toBe(200);
    expect((await worker.fetch(await runsRequest(reserve()), env)).status).toBe(409);
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('1');
    expect((await worker.fetch(await runsRequest(release()), env)).status).toBe(200);
    expect((await worker.fetch(await runsRequest(release()), env)).status).toBe(409);
    expect((await worker.fetch(await runsRequest(reserve()), env)).status).toBe(409);
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('0');

    // Release without a counted reserve (none, or a denied one) refunds nothing.
    await env.CI_FAILURE_DEDUP.put(hourKey('conflict_fixer'), '20');
    expect((await worker.fetch(await runsRequest(release(), { token: await runToken(5) }), env)).status).toBe(409);
    const denied = await worker.fetch(await runsRequest(reserve(), { token: await runToken(6) }), env);
    expect(await denied.json()).toMatchObject({ allowed: false });
    expect((await worker.fetch(await runsRequest(release(), { token: await runToken(6) }), env)).status).toBe(409);
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBe('20');
  });

  it('a re-run attempt gets its own reservation', async () => {
    const env = baseGithubEnv();
    expect((await worker.fetch(await runsRequest(reserve()), env)).status).toBe(200);
    const retry = await jwt({ claims: claims({ run_attempt: '2' }) });
    expect((await worker.fetch(await runsRequest(reserve(), { token: retry }), env)).status).toBe(200);
  });

  it('routes the agent from the event, not the caller', async () => {
    const env = baseGithubEnv();
    const specage = raw();
    specage.pull_request.head.ref = 'specage/x';
    const res = await worker.fetch(await runsRequest(reserve({ raw: specage, agent: 'conflict_fixer' })), env);
    expect(await res.json()).toMatchObject({ allowed: true, agent: 'conflict_fixer_specage' });

    const other = raw();
    other.pull_request.user.login = 'someone-else';
    const denied = await worker.fetch(await runsRequest(reserve({ raw: other }), { token: await runToken(2) }), env);
    expect(await denied.json()).toMatchObject({ allowed: false, agent: null });
  });

  it('rejects stale timestamps and unknown ops/events', async () => {
    const env = baseGithubEnv();
    const send = async (body) => (await worker.fetch(await runsRequest(body), env)).status;
    expect(await send(reserve({ ts: Date.now() - 10 * 60 * 1000 }))).toBe(400);
    expect(await send(reserve({ ts: undefined }))).toBe(400);
    expect(await send(reserve({ op: 'set' }))).toBe(400);
    expect(await send(reserve({ event_type: 'ci_failure' }))).toBe(400);
    expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBeNull();
  });

  describe('OIDC token', () => {
    const rejected = async (opts) => {
      const env = baseGithubEnv();
      expect(await status(env, opts)).toBe(401);
      expect(await env.CI_FAILURE_DEDUP.get(hourKey('conflict_fixer'))).toBeNull();
    };
    const withClaims = async (overrides) => ({ token: await jwt({ claims: claims(overrides) }) });

    it('accepts a valid token', async () => {
      expect(await status(baseGithubEnv())).toBe(200);
      expect(jwksFetches).toBe(1);
      // Cached for the next request.
      expect(await status(baseGithubEnv(), { token: await runToken(2) })).toBe(200);
      expect(jwksFetches).toBe(1);
    });

    it('rejects a missing or malformed Authorization header', async () => {
      await rejected({ authorization: '' });
      await rejected({ authorization: 'Bearer not-a-jwt' });
      await rejected({ authorization: 'sha256=deadbeef' });
    });

    it('rejects the wrong repository or repository_id', async () => {
      await rejected(await withClaims({ repository: 'someone/the-intern' }));
      await rejected(await withClaims({ repository_id: '1' }));
    });

    it('rejects the wrong workflow or ref', async () => {
      const other = 'TheDeepestSpace/the-intern/.github/workflows/dispatcher.yml@refs/heads/main';
      const branch = 'TheDeepestSpace/the-intern/.github/workflows/mergeability-watch.yml@refs/heads/feature';
      const reusable = 'someone/evil/.github/workflows/mergeability-watch.yml@refs/heads/main';
      await rejected(await withClaims({ workflow_ref: other, job_workflow_ref: other }));
      await rejected(await withClaims({ workflow_ref: branch, job_workflow_ref: branch }));
      await rejected(await withClaims({ job_workflow_ref: reusable }));
      await rejected(await withClaims({ event_name: 'workflow_dispatch' }));
    });

    it('rejects the wrong aud or iss', async () => {
      await rejected(await withClaims({ aud: 'https://github.com/TheDeepestSpace' }));
      await rejected(await withClaims({ iss: 'https://evil.example' }));
    });

    it('rejects expired and not-yet-valid tokens (beyond skew)', async () => {
      const now = Math.floor(Date.now() / 1000);
      await rejected(await withClaims({ exp: now - 120 }));
      await rejected(await withClaims({ exp: undefined }));
      await rejected(await withClaims({ nbf: now + 120 }));
      // Within the 60 s skew is fine.
      expect(await status(baseGithubEnv(), await withClaims({ exp: now - 10 }))).toBe(200);
    });

    it('rejects a bad signature', async () => {
      await rejected({ token: await jwt({ key: otherKey }) });
      const good = await jwt();
      const [h, , s] = good.split('.');
      await rejected({ token: `${h}.${b64json(claims({ repository: 'TheDeepestSpace/the-intern', run_id: '999' }))}.${s}` });
    });

    it('rejects alg none and HS256', async () => {
      const p = b64json(claims());
      await rejected({ authorization: `Bearer ${b64json({ alg: 'none', kid: KID })}.${p}.` });
      await rejected({ token: `${b64json({ alg: 'none', kid: KID })}.${p}.${b64url(enc.encode('x'))}` });
      // HS256 "signed" with the public modulus as the HMAC key.
      const h = b64json({ alg: 'HS256', kid: KID });
      const hmacKey = await crypto.subtle.importKey('raw', enc.encode(publicJwk.n), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sig = await crypto.subtle.sign('HMAC', hmacKey, enc.encode(`${h}.${p}`));
      await rejected({ token: `${h}.${p}.${b64url(sig)}` });
    });

    it('rejects an unknown kid after re-fetching the JWKS', async () => {
      await rejected({ token: await jwt({ header: { kid: 'other' } }) });
      expect(jwksFetches).toBe(1);
      // A known kid still works from cache; a repeated unknown kid inside the
      // re-fetch window does not hit the JWKS again.
      expect(await status(baseGithubEnv())).toBe(200);
      await rejected({ token: await jwt({ header: { kid: 'other' } }) });
      expect(jwksFetches).toBe(1);
    });

    it('re-fetches the JWKS on an unknown kid once the cache is old enough (key rotation)', async () => {
      expect(await status(baseGithubEnv())).toBe(200);
      const rotated = { ...publicJwk, kid: 'rotated' };
      globalThis.fetch.mockImplementation(async () => { jwksFetches++; return Response.json({ keys: [rotated] }); });
      vi.useFakeTimers({ now: Date.now() + 2 * 60 * 1000, toFake: ['Date'] });
      try {
        expect(await status(baseGithubEnv(), { token: await jwt({ header: { kid: 'rotated' }, claims: claims({ run_id: '77' }) }) })).toBe(200);
        expect(jwksFetches).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails closed when the JWKS is unreachable', async () => {
      globalThis.fetch.mockImplementation(async () => new Response('down', { status: 503 }));
      await rejected({});
    });

    it('never accepts the webhook HMAC secret', async () => {
      const env = baseGithubEnv();
      expect(await status(env, { authorization: `Bearer ${env.WEBHOOK_SECRET}` })).toBe(401);
    });
  });
});
