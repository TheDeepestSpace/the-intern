import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { SPEC } from '../src/agentic.generated.js';
import { resetActionsOidcCache } from '../src/actions-oidc.js';
import { FlyLock, parseFlyConfig, redact } from '../src/fly.js';
import { baseGithubEnv } from './fixtures.js';

const REPO = 'TheDeepestSpace/tbgwaf';
const ORG = 'test-org';
const FLY_TOKEN = 'FlyV1 fm2_supersecrettokenvalue123,fm2_secondpartvalue456';
const WORKFLOW_REF = 'TheDeepestSpace/the-intern/.github/workflows/dispatcher.yml@refs/heads/main';
const CONFIG = `version: 1\nfly:\n  org: ${ORG}\n`;

let keys;
let otherKeys;
let jwk;
const responses = [];

const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uJson = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));

async function jwt(claims, { key = keys.privateKey, kid = 'k1' } = {}) {
  const h = b64uJson({ alg: 'RS256', kid, typ: 'JWT' });
  const p = b64uJson(claims);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}

function claims(over = {}) {
  const t = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'the-intern-fly',
    repository: 'TheDeepestSpace/the-intern',
    repository_id: '1311536179',
    workflow_ref: WORKFLOW_REF,
    job_workflow_ref: WORKFLOW_REF,
    event_name: 'repository_dispatch',
    ref: 'refs/heads/main',
    run_id: '1000',
    run_attempt: '1',
    iat: t,
    exp: t + 300,
    ...over,
  };
}

function specWithFly(limits = {}) {
  const spec = structuredClone(SPEC);
  spec.fly = { grant_user: 'TheDeepestSpace', orgs: { [ORG]: { repos: ['tbgwaf'] } }, limits: { ...spec.fly.limits, ...limits } };
  return spec;
}

// Durable Object namespace stand-in running the real FlyLock, one per name.
function fakeLockNamespace() {
  const objects = new Map();
  return {
    idFromName: (name) => name,
    get(name) {
      if (!objects.has(name)) {
        const store = new Map();
        objects.set(name, new FlyLock({ storage: {
          get: async (k) => store.get(k),
          put: async (k, v) => { store.set(k, v); },
          delete: async (k) => store.delete(k),
        } }));
      }
      return { fetch: (url, init) => objects.get(name).fetch(new Request(url, init)) };
    },
  };
}

function env(over = {}, limits = {}) {
  return baseGithubEnv({ AGENTIC_SPEC: JSON.stringify(specWithFly(limits)), FLY_TOKEN_TEST_ORG: FLY_TOKEN, FLY_LOCK: fakeLockNamespace(), ...over });
}

// Mutable fake GitHub + Fly state.
let gh;
let fly;
let calls;
let logSpy;

function reset() {
  const now = new Date().toISOString();
  gh = {
    config: CONFIG,
    prs: new Set([7]),
    comments: {
      11: {
        body: '@the-intern-bot fly=write spin up a test server',
        user: { login: 'TheDeepestSpace', type: 'User' },
        issue_url: `https://api.github.com/repos/${REPO}/issues/7`,
        created_at: now,
        updated_at: now,
        performed_via_github_app: null,
      },
    },
  };
  fly = {
    apps: [{ name: 'tbgwaf', machine_count: 1 }, { name: 'tbgwaf-pr-7', network: 'intern-tbgwaf-pr-7', machine_count: 1 }],
    appOrg: { other: 'someone-else' },
    machines: { 'tbgwaf-pr-7': [{ id: 'abcdef0123456789', state: 'started', config: { image: 'x', env: { API_TOKEN: 'shh', PLAIN: 'ok' } } }] },
  };
  calls = [];
}

function mockFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url, method, body: init.body });
    const j = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
    if (url === 'https://token.actions.githubusercontent.com/.well-known/jwks') return j({ keys: [{ ...jwk, kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (url === `https://api.github.com/repos/${REPO}/installation`) return j({ id: 7 });
    if (url === 'https://api.github.com/app/installations/7/access_tokens') return j({ token: 'ghs_readonlytoken' });
    if (url === `https://api.github.com/repos/${REPO}`) return j({ default_branch: 'trunk' });
    if (url.startsWith(`https://api.github.com/repos/${REPO}/contents/.the-intern/config.yaml`)) {
      return gh.config === null ? new Response('', { status: 404 }) : new Response(gh.config, { status: 200 });
    }
    let m = /\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(url);
    if (m) return gh.prs.has(Number(m[1])) ? j({ number: Number(m[1]) }) : j({ message: 'Not Found' }, 404);
    m = /\/issues\/comments\/(\d+)$/.exec(url);
    if (m) return gh.comments[m[1]] ? j(gh.comments[m[1]]) : j({}, 404);
    if (url.startsWith('https://api.machines.dev/v1/apps?org_slug=')) {
      const apps = [...fly.apps];
      if (fly.listDelayMs) await new Promise((r) => setTimeout(r, fly.listDelayMs));
      return j({ apps });
    }
    m = /^https:\/\/api\.machines\.dev\/v1\/apps\/([a-z0-9-]+)\/machines(?:\/([0-9a-f]+))?(?:\/(\w+))?/.exec(url);
    if (m) {
      if (method === 'GET' && !m[2]) return j(fly.machines[m[1]] || []);
      if (method === 'GET') return j((fly.machines[m[1]] || []).find((x) => x.id === m[2]) || {});
      if (method === 'POST' && !m[2]) {
        const mc = { id: 'feedbeef00000001', state: 'created', config: JSON.parse(init.body).config };
        (fly.machines[m[1]] ||= []).push(mc);
        return j(mc);
      }
      return j({ ok: true });
    }
    m = /^https:\/\/api\.machines\.dev\/v1\/apps\/([a-z0-9-]+)$/.exec(url);
    if (m) {
      if (method === 'DELETE') return new Response('', { status: 202 });
      if (!fly.apps.some((a) => a.name === m[1]) && !fly.appOrg[m[1]]) return j({ error: 'not found' }, 404);
      const network = fly.apps.find((a) => a.name === m[1])?.network || 'default';
      return j({ name: m[1], network, organization: { slug: fly.appOrg[m[1]] || ORG } });
    }
    if (url === 'https://api.machines.dev/v1/apps' && method === 'POST') {
      const { name, network } = JSON.parse(init.body);
      fly.apps.push({ name, network, machine_count: 0 });
      return j({}, 201);
    }
    if (url.startsWith('https://api.fly.io/api/v1/apps/tbgwaf/logs')) {
      return j({ data: [{ attributes: { timestamp: 't1', region: 'iad', instance: 'abc', level: 'info', message: 'boot with fm2_supersecrettokenvalue123 and ghp_abcdefghijklmnopqrstuvwxyz0123' } }], meta: { next_token: '' } });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
}

async function call(path, token, body, e) {
  const res = await worker.fetch(new Request(`https://example.com${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body ?? {}),
  }), e);
  const text = await res.text();
  responses.push(text);
  let data = null;
  try { data = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data, text };
}

const register = async (e, body = {}, over = {}) =>
  call('/fly/register', await jwt(claims({ aud: 'the-intern-fly-register', ...over })), {
    target_repo: REPO, issue_number: '7', event_type: 'issue_comment', comment_id: '11', ...body,
  }, e);
const op = async (e, o, args = {}, over = {}) => call('/fly', await jwt(claims(over)), { op: o, args }, e);

beforeAll(async () => {
  const gen = () => crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify'],
  );
  keys = await gen();
  otherKeys = await gen();
  jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
});

beforeEach(() => {
  resetActionsOidcCache();
  reset();
  mockFetch();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  // No response may ever carry the org token (or a part of it).
  for (const r of responses) {
    expect(r).not.toContain('fm2_supersecrettokenvalue123');
    expect(r).not.toContain('fm2_secondpartvalue456');
    expect(r).not.toContain('FLY_TOKEN_TEST_ORG');
  }
  responses.length = 0;
});

describe('OIDC verification', () => {
  it.each([
    ['a missing token', null],
    ['the register audience on /fly', { aud: 'the-intern-fly-register' }],
    ['another audience', { aud: 'the-intern-runs' }],
    ['another repository', { repository: 'evil/the-intern' }],
    ['another repository id', { repository_id: '1' }],
    ['a branch workflow ref', { workflow_ref: WORKFLOW_REF.replace('refs/heads/main', 'refs/heads/x'), job_workflow_ref: WORKFLOW_REF.replace('refs/heads/main', 'refs/heads/x') }],
    ['another workflow', { workflow_ref: WORKFLOW_REF.replace('dispatcher.yml', 'other.yml') }],
    ['an expired token', { exp: Math.floor(Date.now() / 1000) - 600 }],
    ['a pull_request event', { event_name: 'pull_request' }],
  ])('rejects %s', async (_n, over) => {
    const e = env();
    await register(e);
    const token = over === null ? null : await jwt(claims(over));
    const r = await call('/fly', token, { op: 'info' }, e);
    expect(r.status).toBe(401);
  });
  it('rejects a token signed by another key', async () => {
    const e = env();
    const r = await call('/fly', await jwt(claims(), { key: otherKeys.privateKey }), { op: 'info' }, e);
    expect(r.status).toBe(401);
  });
  it('rejects the agent audience on /fly/register (agents cannot register)', async () => {
    const r = await call('/fly/register', await jwt(claims()), { target_repo: REPO }, env());
    expect(r.status).toBe(401);
  });
});

describe('registration', () => {
  it('defaults to read-only and reads the config from the default branch only', async () => {
    const e = env();
    const r = await register(e, { comment_id: '', event_type: 'issue_comment' });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ enabled: true, level: 'read', org: ORG, pr: 7, write_prefix: null });
    const cfg = calls.filter((c) => c.url.includes('/contents/'));
    expect(cfg.map((c) => c.url)).toEqual([`https://api.github.com/repos/${REPO}/contents/.the-intern/config.yaml?ref=trunk`]);
    const token = calls.find((c) => c.url.endsWith('/access_tokens'));
    expect(JSON.parse(token.body).permissions).toEqual({ contents: 'read', issues: 'read', pull_requests: 'read', metadata: 'read' });
  });
  it('is first-write-wins per run attempt', async () => {
    const e = env();
    expect((await register(e, { comment_id: '' })).data.level).toBe('read');
    const again = await register(e);
    expect(again.status).toBe(409);
    expect((await op(e, 'info')).data.result.level).toBe('read');
  });
  it('gives no access without a fly key or config file', async () => {
    gh.config = 'version: 1\nschedules: []\n';
    expect((await register(env())).data).toMatchObject({ enabled: false, reason: expect.stringMatching(/no `fly:` key/) });
    reset();
    gh.config = null;
    expect((await register(env(), {}, { run_id: '2' })).data).toMatchObject({ enabled: false, reason: expect.stringMatching(/no \.the-intern\/config\.yaml/) });
  });
  it('rejects an org the worker has not registered for the repo', async () => {
    gh.config = 'version: 1\nfly:\n  org: someone-elses-org\n';
    const e = env();
    const r = await register(e);
    expect(r.data).toMatchObject({ enabled: false, reason: expect.stringMatching(/not registered/) });
    const o = await op(e, 'apps');
    expect(o.status).toBe(403);
    expect(calls.some((c) => c.url.includes('machines.dev'))).toBe(false);
  });
  it('does not touch GitHub for a repo with no registered org', async () => {
    const r = await register(env(), { target_repo: 'TheDeepestSpace/the-intern' });
    expect(r.data).toMatchObject({ enabled: false });
    expect(calls.filter((c) => c.url.startsWith('https://api.github.com'))).toEqual([]);
  });
  it('answers 403 for an unregistered run', async () => {
    const r = await op(env(), 'apps');
    expect(r.status).toBe(403);
  });
});

describe('write grant', () => {
  it('accepts fly=write from the owner\'s own comment on the PR', async () => {
    const r = await register(env());
    expect(r.data).toMatchObject({ level: 'write', write_prefix: 'tbgwaf-pr-7' });
  });
  it.each([
    ['a bot-authored comment', (c) => { c.user = { login: 'the-intern-bot[bot]', type: 'Bot' }; }],
    ['an App posing as the owner login', (c) => { c.user = { login: 'TheDeepestSpace', type: 'Bot' }; }],
    ['another user', (c) => { c.user = { login: 'alice', type: 'User' }; }],
    ['a comment posted via an app', (c) => { c.performed_via_github_app = { slug: 'x' }; }],
    ['an edited comment', (c) => { c.updated_at = new Date(Date.now() + 60000).toISOString(); }],
    ['a comment on another issue', (c) => { c.issue_url = `https://api.github.com/repos/${REPO}/issues/8`; }],
    ['a comment without fly=write', (c) => { c.body = '@the-intern-bot please fix'; }],
    ['an old comment', (c) => { c.created_at = c.updated_at = new Date(Date.now() - 13 * 3600e3).toISOString(); }],
  ])('stays read-only for %s', async (_n, edit) => {
    edit(gh.comments[11]);
    const r = await register(env());
    expect(r.data).toMatchObject({ enabled: true, level: 'read' });
  });
  it('stays read-only on an issue (write needs a PR)', async () => {
    gh.prs.clear();
    const r = await register(env());
    expect(r.data).toMatchObject({ level: 'read', pr: null, reason: expect.stringMatching(/needs a PR/) });
  });
  it('ignores grants from triggers without a comment (dispatch, CI)', async () => {
    const r = await register(env(), { event_type: 'ci_failure' });
    expect(r.data.level).toBe('read');
  });
});

describe('ops', () => {
  it('serves read ops on org apps and redacts secrets', async () => {
    const e = env();
    await register(e, { comment_id: '' });
    const logs = await op(e, 'logs', { app: 'tbgwaf' });
    expect(logs.status).toBe(200);
    expect(logs.text).toContain('[redacted]');
    expect(logs.text).not.toContain('ghp_abcdef');
    const m = await op(e, 'machine', { app: 'tbgwaf-pr-7', machine: 'abcdef0123456789' });
    expect(m.data.result.config.env).toEqual({ API_TOKEN: '[redacted]', PLAIN: 'ok' });
    const flyCall = calls.find((c) => c.url.includes('/logs'));
    expect(flyCall).toBeTruthy();
  });
  it('refuses apps outside the org', async () => {
    const e = env();
    await register(e, { comment_id: '' });
    fly.appOrg.other = 'someone-else';
    const r = await op(e, 'status', { app: 'other' });
    expect(r.status).toBe(403);
  });
  it('refuses write ops when read-only', async () => {
    const e = env();
    await register(e, { comment_id: '' });
    const r = await op(e, 'machine-restart', { app: 'tbgwaf-pr-7', machine: 'abcdef0123456789' });
    expect(r.status).toBe(403);
    expect(r.data.error).toMatch(/fly=write/);
    expect(calls.some((c) => c.method === 'POST' && c.url.includes('machines.dev'))).toBe(false);
  });
  it('scopes writes to the PR prefix', async () => {
    const e = env();
    await register(e);
    expect((await op(e, 'machine-restart', { app: 'tbgwaf', machine: 'abcdef0123456789' })).status).toBe(403);
    expect((await op(e, 'app-destroy', { app: 'tbgwaf-pr-8' })).status).toBe(403);
    expect((await op(e, 'app-create', { app: 'tbgwaf-pr-70' })).status).toBe(403);
    const ok = await op(e, 'machine-restart', { app: 'tbgwaf-pr-7', machine: 'abcdef0123456789' });
    expect(ok.status).toBe(200);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/apps/tbgwaf-pr-7/machines/abcdef0123456789/restart'))).toBe(true);
  });
  it('caps apps and machines per PR', async () => {
    const e = env({}, { max_apps_per_pr: 2, max_machines_per_pr: 2 });
    await register(e);
    expect((await op(e, 'app-create', { app: 'tbgwaf-pr-7-db' })).status).toBe(200);
    const third = await op(e, 'app-create', { app: 'tbgwaf-pr-7-web' });
    expect(third.status).toBe(403);
    expect(third.data.error).toMatch(/cap/);
    expect((await op(e, 'machine-create', { app: 'tbgwaf-pr-7', config: { image: 'nginx' } })).status).toBe(200);
    const over = await op(e, 'machine-create', { app: 'tbgwaf-pr-7', config: { image: 'nginx' } });
    expect(over.status).toBe(403);
  });
  it('creates PR apps on a per-PR network and refuses machines on the default one', async () => {
    const e = env({}, { max_apps_per_pr: 3 });
    await register(e);
    expect((await op(e, 'app-create', { app: 'tbgwaf-pr-7-db' })).status).toBe(200);
    expect(fly.apps.at(-1)).toMatchObject({ name: 'tbgwaf-pr-7-db', network: 'intern-tbgwaf-pr-7' });
    fly.apps.push({ name: 'tbgwaf-pr-7-web', machine_count: 0 });
    const r = await op(e, 'machine-create', { app: 'tbgwaf-pr-7-web', config: { image: 'nginx' } });
    expect(r.status).toBe(403);
    expect(r.data.error).toMatch(/default network/);
  });
  it.each([
    ['machine-create', { app: 'tbgwaf-pr-7', config: { image: 'nginx' } }, { app: 'tbgwaf-pr-7', config: { image: 'nginx' } }],
    ['app-create', { app: 'tbgwaf-pr-7-db' }, { app: 'tbgwaf-pr-7-web' }],
  ])('lets only one of two overlapping %s calls take the last slot', async (name, first, second) => {
    const e = env({}, { max_apps_per_pr: 2, max_machines_per_pr: 2 });
    await register(e);
    fly.listDelayMs = 100; // make the two calls overlap
    const results = await Promise.all([op(e, name, first), op(e, name, second)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    // The lock is released, and the cap now holds.
    expect((await op(e, name, second)).status).toBe(403);
  });
  it('has no write path for volumes, files or oversized guests', async () => {
    const e = env();
    await register(e);
    expect((await op(e, 'machine-create', { app: 'tbgwaf-pr-7', config: { image: 'x', mounts: [{ volume: 'v' }] } })).status).toBe(400);
    expect((await op(e, 'machine-create', { app: 'tbgwaf-pr-7', config: { image: 'x', files: [] } })).status).toBe(400);
    expect((await op(e, 'machine-create', { app: 'tbgwaf-pr-7', config: { image: 'x', guest: { cpus: 64 } } })).status).toBe(400);
  });
  it('rate limits per run', async () => {
    const e = env({}, { requests_per_minute: 2 });
    await register(e, { comment_id: '' });
    expect((await op(e, 'info')).status).toBe(200);
    expect((await op(e, 'info')).status).toBe(200);
    expect((await op(e, 'info')).status).toBe(429);
  });
  it.each([
    ['retries a transient KV write rejection', 1, 200],
    ['refuses, with an audit line, when KV keeps rejecting writes', Infinity, 429],
  ])('%s', async (_n, failures, status) => {
    const e = env();
    await register(e, { comment_id: '' });
    // Like Workers KV: a second write to a key within a second is rejected.
    const kv = e.CI_FAILURE_DEDUP;
    const written = new Map();
    let rejected = 0;
    e.CI_FAILURE_DEDUP = {
      get: (k) => kv.get(k),
      put: async (k, v, o) => {
        const tooSoon = Date.now() - (written.get(k) ?? -Infinity) < 1000;
        // Infinity: once written, the key stays rejected however long we wait.
        if (rejected < failures && (tooSoon || (failures === Infinity && written.has(k)))) {
          rejected++;
          throw new Error('KV PUT failed: 429 Too Many Requests');
        }
        written.set(k, Date.now());
        return kv.put(k, v, o);
      },
    };
    expect((await op(e, 'info')).status).toBe(200);
    const r = await op(e, 'info');
    expect(r.status).toBe(status);
    expect(rejected).toBeGreaterThan(0);
    const last = logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('fly-audit ')).at(-1);
    expect(JSON.parse(last.slice('fly-audit '.length))).toMatchObject({ op: 'info', status });
  }, 15000);
  it('audits every request', async () => {
    const e = env();
    await register(e, { comment_id: '' });
    await op(e, 'apps');
    const lines = logSpy.mock.calls.map((c) => c[0]).filter((l) => String(l).startsWith('fly-audit '));
    const entries = lines.map((l) => JSON.parse(l.slice('fly-audit '.length)));
    expect(entries.map((x) => x.op)).toEqual(['register', 'apps']);
    expect(entries[1]).toMatchObject({ run: '1000', repo: REPO, pr: 7, level: 'read', status: 200 });
    for (const l of lines) expect(l).not.toContain('fm2_');
  });
});

describe('helpers', () => {
  it('parses the fly key strictly', () => {
    expect(parseFlyConfig(CONFIG)).toEqual({ fly: { org: ORG, app_prefix: null } });
    expect(parseFlyConfig('version: 1\nfly:\n  org: a\n  app_prefix: web\n').fly.app_prefix).toBe('web');
    expect(parseFlyConfig('version: 1\nfly:\n  org: a\n  token: x\n').reason).toMatch(/unknown key/);
    expect(parseFlyConfig('version: 1\nfoo: 1\nfly:\n  org: a\n').reason).toMatch(/unknown top-level/);
  });
  it('redacts exact tokens, their parts and credential-looking values', () => {
    const out = redact({ a: `x ${FLY_TOKEN} y`, DATABASE_URL: 'postgres://u:p@h/db', url: 'https://u:pw@host/x', REDIS_URL: 'redis://:dummy-pass@host:6379', b: 'fm2_secondpartvalue456' }, [FLY_TOKEN]);
    expect(JSON.stringify(out)).not.toMatch(/fm2_|u:p@|pw@|dummy-pass/);
  });
});
