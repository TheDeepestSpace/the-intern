// Actions side of the Fly.io broker (the-intern/docs/fly-broker.md, #433).
// Runs as root in dispatcher.yml, never as the agent user:
//
//   node scripts/fly-broker.js register
//     Before any target code runs: mints an OIDC token with the register-only
//     audience and POSTs the run's target (repo, issue/PR, trigger, comment id,
//     all from this workflow's own resolution) to FLY_BROKER_URL/fly/register.
//     The worker derives the org and access level itself. Writes the answer
//     to OUT_FILE. Best effort: any failure writes { enabled: false } and
//     exits 0, so a broker outage never blocks a run.
//
//   node scripts/fly-broker.js once | refresh
//     `once` writes the first token (fails the helper setup if it can't);
//     `refresh` is the background loop during "Run agent": writes a fresh OIDC token with the
//     agent audience (FLY_AUDIENCE) to TOKEN_FILE every REFRESH_MS. That token
//     is the only credential the agent's `intern-fly` helper ever holds: it
//     is bound to this run, cannot register, and expires in minutes.
//
// ACTIONS_ID_TOKEN_REQUEST_URL/TOKEN (job `id-token: write`) stay in this root
// process; the agent's environment is stripped of them.
'use strict';
const fs = require('fs');
const path = require('path');

const FLY_AUDIENCE = 'the-intern-fly';
const FLY_REGISTER_AUDIENCE = 'the-intern-fly-register';
const REFRESH_MS = 2 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20000;

async function fetchOidcToken(env, audience, fetchImpl = fetch) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error('GitHub OIDC is unavailable (job needs `permissions: id-token: write`)');
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  const res = await fetchImpl(url.toString(), {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub OIDC token request failed (${res.status})`);
  const { value } = await res.json();
  if (!value) throw new Error('GitHub OIDC response had no token');
  return value;
}

function brokerUrl(env, p) {
  const base = String(env.FLY_BROKER_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+/.test(base)) throw new Error('FLY_BROKER_URL is not an https URL');
  return `${base}${p}`;
}

function writeAtomic(file, text, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

async function register(env = process.env, deps = {}) {
  const f = deps.fetchImpl || fetch;
  const out = env.OUT_FILE || 'fly_status.json';
  let status;
  try {
    if (!env.FLY_BROKER_URL) {
      status = { enabled: false, reason: 'Fly broker not configured (FLY_BROKER_URL)' };
    } else if (!env.TARGET_REPO) {
      status = { enabled: false, reason: 'no target repo' };
    } else {
      const jwt = await fetchOidcToken(env, FLY_REGISTER_AUDIENCE, f);
      const res = await f(brokerUrl(env, '/fly/register'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_repo: env.TARGET_REPO || '',
          issue_number: env.ISSUE_NUMBER || '',
          event_type: env.EVENT_TYPE || '',
          comment_id: env.COMMENT_ID || '',
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok || !body) status = { enabled: false, reason: `broker register failed (${res.status}): ${(body?.error || text).slice(0, 200)}` };
      else status = body;
    }
  } catch (err) {
    status = { enabled: false, reason: `broker register failed: ${err.message}` };
  }
  fs.writeFileSync(out, JSON.stringify(status, null, 2));
  console.log(`fly broker: ${status.enabled ? `enabled (${status.level}, org ${status.org}${status.pr ? `, PR #${status.pr}` : ''})` : 'disabled'}${status.reason ? ` — ${status.reason}` : ''}`);
  return status;
}

async function refreshOnce(env, deps = {}) {
  const jwt = await fetchOidcToken(env, FLY_AUDIENCE, deps.fetchImpl || fetch);
  writeAtomic(env.TOKEN_FILE, `${jwt}\n`, 0o644);
}

async function refresh(env = process.env, deps = {}) {
  if (!env.TOKEN_FILE) throw new Error('TOKEN_FILE is required');
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const interval = Number(env.FLY_REFRESH_MS) || REFRESH_MS;
  for (let i = 0; deps.iterations === undefined || i < deps.iterations; i++) {
    try {
      await refreshOnce(env, deps);
    } catch (err) {
      console.error(`fly broker: token refresh failed: ${err.message}`);
    }
    await sleep(interval);
  }
}

if (require.main === module) {
  const cmd = process.argv[2];
  const once = (env = process.env) => {
    if (!env.TOKEN_FILE) throw new Error('TOKEN_FILE is required');
    return refreshOnce(env);
  };
  const run = { register, refresh, once }[cmd];
  if (!run) {
    console.error('usage: fly-broker.js register|refresh|once');
    process.exit(2);
  }
  run().catch((err) => {
    console.error(`fly broker: ${err.message}`);
    process.exit(cmd === 'register' ? 0 : 1);
  });
}

module.exports = { register, refresh, refreshOnce, fetchOidcToken, FLY_AUDIENCE, FLY_REGISTER_AUDIENCE };
