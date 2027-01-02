// Fly.io broker (the-intern/docs/fly-broker.md, issue #433). Deterministic, no
// LLM: the worker holds one Fly token per org registered in agentic.yaml
// `fly.orgs` (worker secret FLY_TOKEN_<SLUG>) and runs a fixed menu of Fly
// operations for dispatched agents. Agents never see a token.
//
// Two endpoints, both authenticated with the dispatcher run's GitHub Actions
// OIDC token (this repo's dispatcher.yml on refs/heads/main only):
//
//   POST /fly/register  audience FLY_REGISTER_AUDIENCE. Called once per run
//     attempt by a trusted dispatcher step before any target code runs (the
//     agent only ever gets FLY_AUDIENCE tokens, so it cannot register). Body
//     { target_repo, issue_number, event_type, comment_id } from the
//     workflow's own resolution. The worker derives everything else itself:
//     the Fly org from the target repo's `.the-intern/config.yaml` on its
//     default branch (must be registered for that repo), whether the issue is
//     a PR, and the access level (write only if the dispatch comment was
//     written by `fly.grant_user` themself and says `fly=write`). First write
//     wins; the record expires with the run.
//
//   POST /fly  audience FLY_AUDIENCE. { op, args } from the agent's
//     `intern-fly` helper. Looked up by the token's run_id/run_attempt.
//
// Every /fly request is rate limited per run and written to the worker log as
// one `fly-audit` JSON line (run, repo, PR, op, app, result). Responses are
// redacted (the org token and anything that looks like a credential).
import YAML from 'yaml';
import { verifyActionsOidc } from './actions-oidc.js';

export const FLY_AUDIENCE = 'the-intern-fly';
export const FLY_REGISTER_AUDIENCE = 'the-intern-fly-register';
export const FLY_CONFIG_PATH = '.the-intern/config.yaml';
const DEFAULT_INFRA_REPOSITORY_ID = '1311536179';
const DISPATCH_EVENTS = ['repository_dispatch', 'workflow_dispatch'];
const RUN_TTL_S = 8 * 3600; // > the 6h job cap
const GRANT_MAX_AGE_MS = 12 * 3600 * 1000;
const EDIT_TOLERANCE_MS = 2000;
const MACHINES_API = 'https://api.machines.dev/v1';
const FLY_API = 'https://api.fly.io';
const FETCH_TIMEOUT_MS = 15000;
const MAX_OUTPUT_CHARS = 60000;

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const APP_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MACHINE_RE = /^[0-9a-f]{8,32}$/;
const REGION_RE = /^[a-z]{3}$/;
const PREFIX_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const GRANT_TOKEN_RE = /(?:^|\s)fly=write(?=\s|$)/i;
const GRANT_EVENTS = {
  issue_comment: (repo, id) => `/repos/${repo}/issues/comments/${id}`,
  pull_request_review_comment: (repo, id) => `/repos/${repo}/pulls/comments/${id}`,
};
const REGISTER_EVENTS = new Set([
  '', 'issue_comment', 'pull_request_review', 'pull_request_review_comment', 'ci_failure',
  'coderabbit_review', 'merge_conflict', 'workflow_dispatch', 'manual', 'dispatch',
]);

export const READ_OPS = ['info', 'apps', 'status', 'machines', 'machine', 'crash', 'logs', 'releases'];
export const WRITE_OPS = ['app-create', 'app-destroy', 'machine-create', 'machine-start', 'machine-stop',
  'machine-restart', 'machine-destroy', 'machine-scale'];

class FlyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (body, status = 200) => Response.json(body, { status });

function infraExpect(env, audience) {
  const owner = env.AGENT_INFRA_OWNER || 'TheDeepestSpace';
  const repo = env.AGENT_INFRA_REPO || 'the-intern';
  const repository = `${owner}/${repo}`;
  return {
    audience,
    repository,
    repositoryId: env.AGENT_INFRA_REPOSITORY_ID || DEFAULT_INFRA_REPOSITORY_ID,
    workflowRef: `${repository}/.github/workflows/dispatcher.yml@refs/heads/main`,
    events: DISPATCH_EVENTS,
  };
}

const runKey = (claims) => `fly-run:${claims.run_id}:${claims.run_attempt}`;

// ---------------------------------------------------------------- GitHub

async function ghFetch(token, path, { accept = 'application/vnd.github+json' } = {}) {
  return fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: accept, 'User-Agent': 'the-intern-fly-broker' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

// A read-only installation token for just the target repo.
async function mintReadToken(repo, deps) {
  const appJwt = deps.appJwt();
  const inst = await fetch(`https://api.github.com/repos/${repo}/installation`, {
    headers: { Authorization: `Bearer ${appJwt}`, Accept: 'application/vnd.github+json', 'User-Agent': 'the-intern-fly-broker' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!inst.ok) throw new FlyError(502, `app not installed on ${repo} (${inst.status})`);
  const { id } = await inst.json();
  const res = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${appJwt}`, Accept: 'application/vnd.github+json', 'User-Agent': 'the-intern-fly-broker', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repositories: [repo.split('/')[1]],
      permissions: { contents: 'read', issues: 'read', pull_requests: 'read', metadata: 'read' },
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new FlyError(502, `token mint failed (${res.status})`);
  return (await res.json()).token;
}

// `fly:` of the repo's .the-intern/config.yaml at its default branch head.
// Returns { fly } | { reason }.
export function parseFlyConfig(text) {
  let doc;
  try {
    doc = YAML.parse(text);
  } catch {
    return { reason: `${FLY_CONFIG_PATH}: invalid YAML` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { reason: `${FLY_CONFIG_PATH}: top level must be a mapping` };
  if (doc.version !== 1) return { reason: `${FLY_CONFIG_PATH}: version must be 1` };
  const unknown = Object.keys(doc).filter((k) => !['version', 'schedules', 'fly'].includes(k));
  if (unknown.length) return { reason: `${FLY_CONFIG_PATH}: unknown top-level key "${unknown[0]}"` };
  const f = doc.fly;
  if (f === undefined || f === null) return { reason: `no \`fly:\` key in ${FLY_CONFIG_PATH}` };
  if (typeof f !== 'object' || Array.isArray(f)) return { reason: 'fly: must be a mapping' };
  const bad = Object.keys(f).filter((k) => !['org', 'app_prefix'].includes(k));
  if (bad.length) return { reason: `fly: unknown key "${bad[0]}"` };
  if (typeof f.org !== 'string' || !APP_RE.test(f.org)) return { reason: 'fly.org: a Fly org slug is required' };
  if (f.app_prefix !== undefined && (typeof f.app_prefix !== 'string' || !PREFIX_RE.test(f.app_prefix))) {
    return { reason: 'fly.app_prefix: lowercase letters, digits or -, at most 31 chars' };
  }
  return { fly: { org: f.org, app_prefix: f.app_prefix || null } };
}

async function readFlyConfig(repo, token) {
  const info = await ghFetch(token, `/repos/${repo}`);
  if (!info.ok) throw new FlyError(502, `repo lookup failed (${info.status})`);
  const meta = await info.json();
  const branch = meta.default_branch;
  // Default branch only: a PR cannot repoint the org until it is merged.
  const res = await ghFetch(token, `/repos/${repo}/contents/${FLY_CONFIG_PATH}?ref=${encodeURIComponent(branch)}`, {
    accept: 'application/vnd.github.raw+json',
  });
  if (res.status === 404) return { reason: `no ${FLY_CONFIG_PATH} on ${branch}` };
  if (!res.ok) throw new FlyError(502, `${FLY_CONFIG_PATH} read failed (${res.status})`);
  return parseFlyConfig(await res.text());
}

// Whether the dispatch comment grants `fly=write`: written by grant_user
// themself (a User, not a bot/App, not via an App), on this issue/PR, not
// edited after posting, recent, and containing the `fly=write` token.
// Returns { granted, reason }.
export async function checkGrant({ repo, issue, eventType, commentId, grantUser, token, now = Date.now() }) {
  if (!commentId) return { granted: false, reason: 'no dispatch comment' };
  const path = GRANT_EVENTS[eventType];
  if (!path) return { granted: false, reason: `grants are only read from issue/PR comments (not ${eventType || 'this trigger'})` };
  if (!grantUser) return { granted: false, reason: 'no fly.grant_user configured' };
  const res = await ghFetch(token, path(repo, commentId));
  if (!res.ok) return { granted: false, reason: `dispatch comment not readable (${res.status})` };
  const c = await res.json();
  if (!GRANT_TOKEN_RE.test(String(c.body || ''))) return { granted: false, reason: 'no fly=write on the dispatch comment' };
  if (String(c.user?.login || '').toLowerCase() !== String(grantUser).toLowerCase() || c.user?.type !== 'User') {
    return { granted: false, reason: `fly=write ignored: comment not written by ${grantUser}` };
  }
  if (c.performed_via_github_app) return { granted: false, reason: 'fly=write ignored: comment posted via an app' };
  const issueUrl = eventType === 'issue_comment' ? c.issue_url : c.pull_request_url;
  const suffix = eventType === 'issue_comment' ? `/issues/${issue}` : `/pulls/${issue}`;
  if (!issue || !String(issueUrl || '').toLowerCase().endsWith(`/repos/${repo.toLowerCase()}${suffix}`)) {
    return { granted: false, reason: 'fly=write ignored: comment is not on this issue/PR' };
  }
  const created = Date.parse(c.created_at);
  const updated = Date.parse(c.updated_at || c.created_at);
  if (!Number.isFinite(created) || now - created > GRANT_MAX_AGE_MS) return { granted: false, reason: 'fly=write ignored: comment too old' };
  // REST cannot tell who edited a comment, so any edit voids the grant.
  if (!Number.isFinite(updated) || updated - created > EDIT_TOLERANCE_MS) {
    return { granted: false, reason: 'fly=write ignored: comment was edited (post a new one)' };
  }
  return { granted: true, reason: `granted by ${c.user.login}` };
}

// Computes the run's Fly access (stored in KV by /fly/register).
async function resolveRunAccess(body, claims, env, deps) {
  const base = { run_id: String(claims.run_id), run_attempt: String(claims.run_attempt), enabled: false, level: 'none' };
  const repo = body.target_repo;
  if (!repo) return { ...base, reason: 'no target repo' };
  const spec = deps.spec;
  if (!deps.flyRepoRegistered(spec, repo)) return { ...base, repo, reason: `${repo} has no Fly org registered in agentic.yaml` };
  const token = await (deps.mintReadToken ? deps.mintReadToken(repo) : mintReadToken(repo, deps));
  const cfg = await readFlyConfig(repo, token);
  if (!cfg.fly) return { ...base, repo, reason: cfg.reason };
  const reg = deps.flyOrgForRepo(spec, repo, cfg.fly.org);
  if (!reg) return { ...base, repo, reason: `Fly org ${cfg.fly.org} is not registered for ${repo}` };
  if (!env[reg.token_secret]) return { ...base, repo, reason: `worker has no ${reg.token_secret} secret` };
  const prefix = cfg.fly.app_prefix || repo.split('/')[1].toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 31);
  const issue = body.issue_number ? Number(body.issue_number) : null;
  let pr = null;
  if (issue) {
    const p = await ghFetch(token, `/repos/${repo}/pulls/${issue}`);
    if (p.ok) pr = issue;
  }
  const grant = await checkGrant({
    repo, issue, eventType: body.event_type, commentId: body.comment_id, grantUser: reg.grant_user, token, now: deps.now(),
  });
  let level = 'read';
  let reason = grant.reason;
  if (grant.granted) {
    if (pr) level = 'write';
    else reason = `${grant.reason}, but write needs a PR: re-dispatch fly=write on the PR`;
  }
  return { ...base, enabled: true, repo, org: reg.org, prefix, issue, pr, level, reason, limits: reg.limits, token_secret: reg.token_secret };
}

// What the agent may see about its own access (never the token/secret name).
function publicView(rec) {
  const out = { enabled: rec.enabled, level: rec.level, reason: rec.reason || null };
  if (rec.enabled) {
    Object.assign(out, {
      repo: rec.repo, org: rec.org, pr: rec.pr, issue: rec.issue,
      write_prefix: rec.level === 'write' ? `${rec.prefix}-pr-${rec.pr}` : null,
      ops: rec.level === 'write' ? [...READ_OPS, ...WRITE_OPS] : READ_OPS,
      limits: rec.limits,
    });
  }
  return out;
}

// ---------------------------------------------------------------- redaction

const SECRET_KEY_RE = /(^|[_-])(token|secret|secrets|password|passwd|pwd|api_?key|private_?key|credentials?|dsn|cookie|raw_value|database_url)($|[_-])/i;
const SECRET_VALUE_RES = [
  /FlyV1\s+[^\s"']+/g,
  /\bfm[12][ar]?_[A-Za-z0-9+/=_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

export function redact(value, secrets = []) {
  const exact = [];
  for (const s of secrets) {
    if (!s) continue;
    exact.push(s);
    for (const part of String(s).replace(/^FlyV1\s+/, '').split(',')) if (part.length >= 8) exact.push(part.trim());
  }
  exact.sort((a, b) => b.length - a.length);
  const str = (s) => {
    let out = s;
    for (const e of exact) out = out.split(e).join('[redacted]');
    for (const re of SECRET_VALUE_RES) out = out.replace(re, '[redacted]');
    return out.replace(/(:\/\/)[^\s:/@]*:[^\s@/]+@/g, '$1[redacted]@');
  };
  const walk = (v, key) => {
    if (typeof v === 'string') return key && SECRET_KEY_RE.test(key) ? '[redacted]' : str(v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[str(k)] = walk(x, k);
      return o;
    }
    return v;
  };
  return walk(value);
}

// ---------------------------------------------------------------- Fly client

function flyAuth(token) {
  const t = String(token).trim();
  return /^FlyV1\s/.test(t) ? t : `Bearer ${t}`;
}

async function flyCall(token, url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: flyAuth(token), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  if (!res.ok) {
    const msg = typeof data === 'object' && data ? data.error || data.message || JSON.stringify(data) : String(data || '');
    throw new FlyError(res.status === 404 ? 404 : 502, `fly API ${method} ${new URL(url).pathname} -> ${res.status}: ${String(msg).slice(0, 300)}`);
  }
  return data;
}

const machinesUrl = (p) => `${MACHINES_API}${p}`;

function summarizeMachine(m) {
  return {
    id: m.id, name: m.name, state: m.state, region: m.region,
    image: m.config?.image || m.image_ref?.repository || null,
    guest: m.config?.guest || null,
    created_at: m.created_at, updated_at: m.updated_at,
    checks: (m.checks || []).map((c) => ({ name: c.name, status: c.status, output: c.output })),
  };
}

function exitEvents(m) {
  return (m.events || [])
    .filter((e) => e.type === 'exit' || (e.request && e.request.exit_event))
    .map((e) => ({
      type: e.type, status: e.status, source: e.source, timestamp: e.timestamp,
      exit_code: e.request?.exit_event?.exit_code ?? null,
      oom_killed: e.request?.exit_event?.oom_killed ?? null,
      requested_stop: e.request?.exit_event?.requested_stop ?? null,
    }));
}

// ---------------------------------------------------------------- per-PR lock

const LOCK_LEASE_MS = 5 * 60 * 1000; // frees a lock whose holder died

// Durable Object (one per org + PR) holding a lease: KV has no atomic
// check-and-set, so it cannot guard the count-then-create of the per-PR caps.
export class FlyLock {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const { release } = await request.json();
    const held = await this.storage.get('lease');
    if (release) {
      if (held?.id === release) await this.storage.delete('lease');
      return Response.json({});
    }
    if (held && held.until > Date.now()) return Response.json({ lease: null });
    const lease = crypto.randomUUID();
    await this.storage.put('lease', { id: lease, until: Date.now() + LOCK_LEASE_MS });
    return Response.json({ lease });
  }
}

async function withPrLock(ctx, fn) {
  const ns = ctx.env.FLY_LOCK;
  if (!ns) throw new FlyError(500, 'misconfigured: worker has no FLY_LOCK binding');
  const stub = ns.get(ns.idFromName(`${ctx.rec.org}/${prPattern(ctx.rec).base}`));
  const call = async (body) => (await stub.fetch('https://fly-lock/', { method: 'POST', body: JSON.stringify(body) })).json();
  const { lease } = await call({});
  if (!lease) throw new FlyError(409, 'another create is in progress for this PR; retry shortly');
  try {
    return await fn();
  } finally {
    // A failed release only delays the next create until the lease expires.
    await call({ release: lease }).catch(() => {});
  }
}

// ---------------------------------------------------------------- ops

function need(cond, msg) {
  if (!cond) throw new FlyError(400, msg);
}
const appArg = (a) => (need(typeof a === 'string' && APP_RE.test(a), 'app: a Fly app name'), a);
const machineArg = (m) => (need(typeof m === 'string' && MACHINE_RE.test(m), 'machine: a Fly machine id'), m);

function prPattern(rec) {
  const base = `${rec.prefix}-pr-${rec.pr}`;
  return { base, test: (name) => name === base || (name.startsWith(`${base}-`) && APP_RE.test(name)) };
}

// The only write scope: apps named <prefix>-pr-<N>[-suffix] for the run's PR.
function assertWritable(rec, app) {
  if (rec.level !== 'write') {
    throw new FlyError(403, 'read-only: write ops need the owner to re-dispatch with fly=write on the PR');
  }
  const p = prPattern(rec);
  if (!p.test(app)) throw new FlyError(403, `write ops are limited to apps named ${p.base} or ${p.base}-<suffix>`);
}

async function getAppInOrg(ctx, app) {
  const a = await flyCall(ctx.token, machinesUrl(`/apps/${app}`));
  if (!a || a.organization?.slug !== ctx.rec.org) throw new FlyError(403, `app ${app} is not in Fly org ${ctx.rec.org}`);
  return a;
}

async function listOrgApps(ctx) {
  const r = await flyCall(ctx.token, machinesUrl(`/apps?org_slug=${encodeURIComponent(ctx.rec.org)}`));
  return Array.isArray(r?.apps) ? r.apps : [];
}

async function listMachines(ctx, app) {
  const r = await flyCall(ctx.token, machinesUrl(`/apps/${app}/machines`));
  return Array.isArray(r) ? r : [];
}

const ALLOWED_MACHINE_CONFIG_KEYS = ['image', 'env', 'guest', 'services', 'checks', 'restart', 'auto_destroy',
  'init', 'metadata', 'stop_config', 'metrics', 'schedule', 'dns'];

function checkGuest(rec, guest) {
  if (guest === undefined) return;
  need(guest && typeof guest === 'object' && !Array.isArray(guest), 'config.guest: must be an object');
  if (guest.cpus !== undefined) need(Number.isInteger(guest.cpus) && guest.cpus >= 1 && guest.cpus <= rec.limits.max_cpus, `guest.cpus: 1-${rec.limits.max_cpus}`);
  if (guest.memory_mb !== undefined) need(Number.isInteger(guest.memory_mb) && guest.memory_mb >= 256 && guest.memory_mb <= rec.limits.max_memory_mb, `guest.memory_mb: 256-${rec.limits.max_memory_mb}`);
  if (guest.gpus !== undefined || guest.gpu_kind !== undefined) throw new FlyError(400, 'guest: GPUs are not allowed');
}

const OPS = {
  async info(ctx) {
    return publicView(ctx.rec);
  },
  async apps(ctx) {
    const apps = await listOrgApps(ctx);
    return apps.map((a) => ({ name: a.name, machine_count: a.machine_count, network: a.network }));
  },
  async status(ctx, { app }) {
    const a = await getAppInOrg(ctx, appArg(app));
    const machines = await listMachines(ctx, app);
    return { app: a.name, status: a.status, machine_count: machines.length, machines: machines.map(summarizeMachine) };
  },
  async machines(ctx, { app }) {
    await getAppInOrg(ctx, appArg(app));
    return (await listMachines(ctx, app)).map(summarizeMachine);
  },
  async machine(ctx, { app, machine }) {
    await getAppInOrg(ctx, appArg(app));
    return flyCall(ctx.token, machinesUrl(`/apps/${app}/machines/${machineArg(machine)}`));
  },
  async crash(ctx, { app }) {
    await getAppInOrg(ctx, appArg(app));
    const machines = await listMachines(ctx, app);
    return machines
      .map((m) => ({ id: m.id, name: m.name, state: m.state, region: m.region, exits: exitEvents(m) }))
      .filter((m) => m.exits.length || ['stopped', 'failed', 'destroyed'].includes(m.state));
  },
  async logs(ctx, { app, machine, region, limit }) {
    await getAppInOrg(ctx, appArg(app));
    if (machine !== undefined) machineArg(machine);
    if (region !== undefined) need(typeof region === 'string' && REGION_RE.test(region), 'region: a 3-letter Fly region');
    const max = limit === undefined ? 200 : Number(limit);
    need(Number.isInteger(max) && max >= 1 && max <= 1000, 'limit: 1-1000');
    const lines = [];
    let next = '';
    for (let page = 0; page < 5 && lines.length < max; page++) {
      const q = new URLSearchParams({ next_token: next, instance: machine || '', region: region || '' });
      const r = await flyCall(ctx.token, `${FLY_API}/api/v1/apps/${app}/logs?${q}`);
      const data = Array.isArray(r?.data) ? r.data : [];
      for (const d of data) {
        const at = d.attributes || d;
        lines.push(`${at.timestamp || ''} ${at.region || ''} ${at.instance || ''} [${at.level || ''}] ${at.message ?? ''}`);
      }
      const nt = r?.meta?.next_token;
      if (!data.length || !nt || nt === next) break;
      next = nt;
    }
    return lines.slice(-max);
  },
  async releases(ctx, { app }) {
    await getAppInOrg(ctx, appArg(app));
    const r = await flyCall(ctx.token, `${FLY_API}/graphql`, {
      method: 'POST',
      body: {
        query: 'query($name: String!) { app(name: $name) { releasesUnprocessed(first: 20) { nodes { version status description reason createdAt } } } }',
        variables: { name: app },
      },
    });
    if (r?.errors?.length) throw new FlyError(502, `fly GraphQL: ${String(r.errors[0].message).slice(0, 200)}`);
    return r?.data?.app?.releasesUnprocessed?.nodes || [];
  },

  async 'app-create'(ctx, { app }) {
    assertWritable(ctx.rec, appArg(app));
    const p = prPattern(ctx.rec);
    return withPrLock(ctx, async () => {
      const existing = (await listOrgApps(ctx)).filter((a) => p.test(a.name));
      if (existing.length >= ctx.rec.limits.max_apps_per_pr) {
        throw new FlyError(403, `cap reached: at most ${ctx.rec.limits.max_apps_per_pr} apps per PR (${existing.map((a) => a.name).join(', ')})`);
      }
      // A private network per PR: code in a test app must not reach the apps
      // (production included) on the org's default network.
      const network = `intern-${p.base}`;
      await flyCall(ctx.token, machinesUrl('/apps'), { method: 'POST', body: { name: app, org_slug: ctx.rec.org, network } });
      return { created: app, org: ctx.rec.org, network };
    });
  },
  async 'app-destroy'(ctx, { app }) {
    assertWritable(ctx.rec, appArg(app));
    await getAppInOrg(ctx, app);
    await flyCall(ctx.token, machinesUrl(`/apps/${app}`), { method: 'DELETE' });
    return { destroyed: app };
  },
  async 'machine-create'(ctx, { app, config, region, name }) {
    assertWritable(ctx.rec, appArg(app));
    need(config && typeof config === 'object' && !Array.isArray(config), 'config: a Fly machine config object');
    const bad = Object.keys(config).filter((k) => !ALLOWED_MACHINE_CONFIG_KEYS.includes(k));
    need(!bad.length, `config: not allowed: ${bad.join(', ')} (volumes, files, secrets and processes have no write path)`);
    need(typeof config.image === 'string' && config.image.length > 0, 'config.image: required');
    if (config.env !== undefined) {
      need(config.env && typeof config.env === 'object' && !Array.isArray(config.env)
        && Object.values(config.env).every((v) => typeof v === 'string'), 'config.env: map of strings');
    }
    checkGuest(ctx.rec, config.guest);
    if (region !== undefined) need(typeof region === 'string' && REGION_RE.test(region), 'region: a 3-letter Fly region');
    if (name !== undefined) need(typeof name === 'string' && APP_RE.test(name), 'name: lowercase letters, digits or -');
    const { network } = await getAppInOrg(ctx, app);
    // Apps made by other tooling may sit on the default network (see app-create).
    if (!network || network === 'default') {
      throw new FlyError(403, `app ${app} is on the org's default network; machine-create needs an app on its own network (see app-create)`);
    }
    const p = prPattern(ctx.rec);
    return withPrLock(ctx, async () => {
      let total = 0;
      for (const a of (await listOrgApps(ctx)).filter((x) => p.test(x.name))) {
        total += (await listMachines(ctx, a.name)).filter((m) => m.state !== 'destroyed').length;
      }
      if (total >= ctx.rec.limits.max_machines_per_pr) {
        throw new FlyError(403, `cap reached: at most ${ctx.rec.limits.max_machines_per_pr} machines per PR`);
      }
      const m = await flyCall(ctx.token, machinesUrl(`/apps/${app}/machines`), {
        method: 'POST', body: { config, ...(region ? { region } : {}), ...(name ? { name } : {}) },
      });
      return summarizeMachine(m || {});
    });
  },
  async 'machine-start'(ctx, a) {
    return await machineAction(ctx, a, 'start');
  },
  async 'machine-stop'(ctx, a) {
    return await machineAction(ctx, a, 'stop');
  },
  async 'machine-restart'(ctx, a) {
    return await machineAction(ctx, a, 'restart');
  },
  async 'machine-destroy'(ctx, { app, machine }) {
    assertWritable(ctx.rec, appArg(app));
    machineArg(machine);
    await getAppInOrg(ctx, app);
    await flyCall(ctx.token, machinesUrl(`/apps/${app}/machines/${machine}?force=true`), { method: 'DELETE' });
    return { destroyed: machine, app };
  },
  async 'machine-scale'(ctx, { app, machine, cpus, memory_mb: memoryMb }) {
    assertWritable(ctx.rec, appArg(app));
    machineArg(machine);
    const guest = {};
    if (cpus !== undefined) guest.cpus = Number(cpus);
    if (memoryMb !== undefined) guest.memory_mb = Number(memoryMb);
    need(Object.keys(guest).length, 'machine-scale: give cpus and/or memory_mb');
    checkGuest(ctx.rec, guest);
    await getAppInOrg(ctx, app);
    const m = await flyCall(ctx.token, machinesUrl(`/apps/${app}/machines/${machine}`));
    const config = { ...(m?.config || {}), guest: { ...(m?.config?.guest || {}), ...guest } };
    const updated = await flyCall(ctx.token, machinesUrl(`/apps/${app}/machines/${machine}`), { method: 'POST', body: { config } });
    return summarizeMachine(updated || {});
  },
};

async function machineAction(ctx, { app, machine }, action) {
  assertWritable(ctx.rec, appArg(app));
  machineArg(machine);
  await getAppInOrg(ctx, app);
  await flyCall(ctx.token, machinesUrl(`/apps/${app}/machines/${machine}/${action}`), { method: 'POST' });
  return { [action]: machine, app };
}

// ---------------------------------------------------------------- rate limit + audit

// KV takes one write per second per key and rejects the rest.
const KV_RETRY_MS = [1100, 2200];

async function putWithRetry(kv, key, value, opts, sleep) {
  for (let i = 0; ; i++) {
    try {
      return await kv.put(key, value, opts);
    } catch (err) {
      if (i >= KV_RETRY_MS.length) throw err;
      await sleep(KV_RETRY_MS[i]);
    }
  }
}

async function rateLimit(env, key, limits, now, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const kv = env.CI_FAILURE_DEDUP;
  if (!kv) return null; // fail closed is handled by the caller
  const minuteKey = `fly-rl:${key}:${Math.floor(now / 60000)}`;
  const totalKey = `fly-rt:${key}`;
  const [m, t] = await Promise.all([kv.get(minuteKey), kv.get(totalKey)]);
  const minute = Number(m) || 0;
  const total = Number(t) || 0;
  if (minute >= limits.requests_per_minute) return `rate limit: ${limits.requests_per_minute} requests/minute per run`;
  if (total >= limits.requests_per_run) return `rate limit: ${limits.requests_per_run} requests per run`;
  await putWithRetry(kv, minuteKey, String(minute + 1), { expirationTtl: 120 }, sleep);
  await putWithRetry(kv, totalKey, String(total + 1), { expirationTtl: RUN_TTL_S }, sleep);
  return '';
}

function audit(entry) {
  console.log(`fly-audit ${JSON.stringify({ ts: new Date().toISOString(), ...entry })}`);
}

// ---------------------------------------------------------------- handlers

async function readJson(request) {
  try {
    const v = JSON.parse(await request.text());
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export async function handleFlyRegister(request, env, deps) {
  if (!env.CI_FAILURE_DEDUP) return json({ error: 'misconfigured: CI_FAILURE_DEDUP' }, 500);
  let claims;
  try {
    claims = await verifyActionsOidc(request.headers.get('Authorization'), infraExpect(env, FLY_REGISTER_AUDIENCE), { now: deps.now() });
  } catch (err) {
    console.log(`fly register: rejected token: ${err.message}`);
    return json({ error: 'unauthorized' }, 401);
  }
  const body = await readJson(request);
  if (!body) return json({ error: 'bad request: JSON object expected' }, 400);
  const b = {
    target_repo: String(body.target_repo ?? ''),
    issue_number: String(body.issue_number ?? ''),
    event_type: String(body.event_type ?? ''),
    comment_id: String(body.comment_id ?? ''),
  };
  if (b.target_repo && !REPO_RE.test(b.target_repo)) return json({ error: 'bad request: target_repo' }, 400);
  if (b.issue_number && !/^[0-9]{1,10}$/.test(b.issue_number)) return json({ error: 'bad request: issue_number' }, 400);
  if (b.comment_id && !/^[0-9]{1,20}$/.test(b.comment_id)) return json({ error: 'bad request: comment_id' }, 400);
  if (!REGISTER_EVENTS.has(b.event_type)) return json({ error: 'bad request: event_type' }, 400);

  const key = runKey(claims);
  if (await env.CI_FAILURE_DEDUP.get(key)) return json({ error: 'conflict: this run is already registered' }, 409);
  let rec;
  try {
    rec = await resolveRunAccess(b, claims, env, deps);
  } catch (err) {
    const status = err instanceof FlyError ? err.status : 500;
    audit({ run: claims.run_id, attempt: claims.run_attempt, repo: b.target_repo, op: 'register', result: `error ${status}` });
    return json({ error: `register failed: ${err.message}` }, status >= 500 ? 502 : status);
  }
  rec.registered_at = deps.now();
  await env.CI_FAILURE_DEDUP.put(key, JSON.stringify(rec), { expirationTtl: RUN_TTL_S });
  audit({ run: claims.run_id, attempt: claims.run_attempt, repo: rec.repo || b.target_repo, pr: rec.pr ?? null, op: 'register', level: rec.level, result: rec.reason || 'ok' });
  return json(publicView(rec));
}

export async function handleFlyRequest(request, env, deps) {
  if (!env.CI_FAILURE_DEDUP) return json({ error: 'misconfigured: CI_FAILURE_DEDUP' }, 500);
  let claims;
  try {
    claims = await verifyActionsOidc(request.headers.get('Authorization'), infraExpect(env, FLY_AUDIENCE), { now: deps.now() });
  } catch (err) {
    console.log(`fly: rejected token: ${err.message}`);
    return json({ error: 'unauthorized' }, 401);
  }
  const key = runKey(claims);
  let rec = null;
  try {
    rec = JSON.parse((await env.CI_FAILURE_DEDUP.get(key)) || 'null');
  } catch {
    rec = null;
  }
  const body = await readJson(request);
  const op = body && typeof body.op === 'string' ? body.op : '';
  const args = body && body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
  const app = typeof args.app === 'string' ? args.app.slice(0, 64) : null;
  const log = (status, result) => audit({ run: claims.run_id, attempt: claims.run_attempt, repo: rec?.repo || null, pr: rec?.pr ?? null, level: rec?.level || 'none', op: op.slice(0, 32), app, status, result });

  if (!rec) {
    log(403, 'not registered');
    return json({ error: 'this run has no Fly access (not registered)' }, 403);
  }
  if (!rec.enabled) {
    log(403, rec.reason);
    return json({ error: `no Fly access for this run: ${rec.reason}` }, 403);
  }
  if (!body || !op) {
    log(400, 'bad request');
    return json({ error: 'bad request: { op, args } expected' }, 400);
  }
  if (!READ_OPS.includes(op) && !WRITE_OPS.includes(op)) {
    log(400, 'unknown op');
    return json({ error: `unknown op '${op}'; ops: ${[...READ_OPS, ...WRITE_OPS].join(', ')}` }, 400);
  }
  let limited;
  try {
    limited = await rateLimit(env, key, rec.limits, deps.now(), deps.sleep);
  } catch {
    // Refuse rather than run an op that was not counted.
    limited = 'rate limit: could not record this request; retry in a few seconds';
  }
  if (limited) {
    log(429, limited);
    return json({ error: limited }, 429);
  }
  const token = env[rec.token_secret];
  if (!token) {
    log(500, 'token missing');
    return json({ error: 'misconfigured: worker has no token for this org' }, 500);
  }
  try {
    const result = await OPS[op]({ rec, token, env }, args);
    let out = redact(result, [token]);
    let text = JSON.stringify(out);
    if (text.length > MAX_OUTPUT_CHARS) {
      out = { truncated: true, text: text.slice(0, MAX_OUTPUT_CHARS) };
    }
    log(200, 'ok');
    return json({ ok: true, op, result: out });
  } catch (err) {
    const status = err instanceof FlyError ? err.status : 500;
    const msg = redact(String(err.message || err), [token]);
    log(status, msg.slice(0, 200));
    return json({ ok: false, op, error: msg }, status);
  }
}
