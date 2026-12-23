// Hourly collector for cross-repo scheduled jobs (docs/repo-schedules.md).
// Per tick: for each repo in agentic.yaml `repo_schedules.repos` (default-deny),
// read .the-intern/schedules.yaml at its default branch, plan which jobs are due
// (lib/repo-schedules.js, pure), persist job state to the orphan
// `repo-schedules` branch of the-intern-data BEFORE dispatching (at-most-once),
// then fire dispatcher.yml once per due job (dispatch_agent hop) and report
// problems to the admin on Telegram.
//
// Env: APP_ID, APP_PRIVATE_KEY (read tokens, one per repo, contents/PRs read
// only), GH_TOKEN (the workflow's GITHUB_TOKEN, actions:write on this repo; its
// actor is the `github-actions[bot]` caller in agentic.yaml), GITHUB_REPOSITORY,
// DISPATCH_REF (default main), DATA_REPO_TOKEN, TG_BOT_TOKEN, TG_ADMIN_CHAT_ID,
// DRY_RUN=true (plan and print only: no state write, dispatch or Telegram),
// REPO_SCHEDULES_REPOS (comma list narrowing the allowlist, never widening it),
// MAX_JOBS_PER_TICK (default: agentic.yaml settings.max_jobs_per_tick, else 5).
const path = require('path');
const { execFileSync } = require('child_process');
const { loadSpecFile, repoScheduleRepos } = require('./lib/agentic-yaml');
const rs = require('./lib/repo-schedules');
const { getInstallationToken, getPrivateKey } = require('./mint-installation-token.js');

const API = 'https://api.github.com';
const FETCH_TIMEOUT_MS = 30_000;
const PR_WINDOW = 50; // most recent PRs fetched per repo for run-PR detection

const headers = (token) => ({ Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'the-intern-bot-repo-schedules' });

async function gh(token, url, { method = 'GET', body } = {}, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}${url}`, {
    method, headers: { ...headers(token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  return res;
}

// Reads one allowlisted repo: default branch, schedules file at that branch's
// head, and its recent PRs. Never throws: a failure becomes { file: { error } }
// so one broken repo cannot stop the tick.
async function readRepo(repo, token, deps = {}) {
  const f = deps.fetchImpl || fetch;
  try {
    const info = await gh(token, `/repos/${repo}`, {}, f);
    if (!info.ok) throw new Error(`repo -> ${info.status}`);
    const meta = await info.json();
    if (meta.archived || meta.disabled) return { repo, defaultBranch: meta.default_branch, file: { absent: true }, prs: [] };
    const defaultBranch = meta.default_branch;
    const res = await gh(token, `/repos/${repo}/contents/${rs.SCHEDULES_PATH}?ref=${encodeURIComponent(defaultBranch)}`,
      {}, (u, o) => f(u, { ...o, headers: { ...o.headers, Accept: 'application/vnd.github.raw+json' } }));
    if (res.status === 404 || res.status === 409) return { repo, defaultBranch, file: { absent: true }, prs: [] };
    if (!res.ok) throw new Error(`${rs.SCHEDULES_PATH} -> ${res.status}`);
    const text = await res.text();
    const pr = await gh(token, `/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=${PR_WINDOW}`, {}, f);
    if (!pr.ok) throw new Error(`pulls -> ${pr.status}`);
    const prs = (await pr.json()).map((p) => ({
      number: p.number, state: p.state === 'open' ? 'open' : 'closed', head: p.head?.ref || '',
      labels: (p.labels || []).map((l) => l.name), createdAt: p.created_at,
    }));
    return { repo, defaultBranch, file: { text }, prs };
  } catch (err) {
    return { repo, defaultBranch: '', file: { error: err.message }, prs: [] };
  }
}

// The dispatch_agent request for one planned job. The prompt always comes from
// the declaring repo's own .the-intern/prompts/ on its default branch ($default);
// agentic.yaml's caller entry refuses anything else.
function buildRequest(d) {
  const req = {
    prompt: `${d.repo}:${d.promptFile}@$default`,
    repo: d.repo,
    repo_scope: d.access,
    timeout: `${d.timeoutMinutes}m`,
    context: {
      source: 'repo-schedule', job: d.job, fire: new Date(d.fire).toISOString(),
      branch_prefix: rs.branchPrefix(d.job), pr_label: rs.labelName(d.job),
    },
  };
  if (d.backend) req.backend = d.backend;
  if (d.model && d.model !== 'default') req.model = d.model;
  return req;
}

async function fireDispatch(d, env, fetchImpl = fetch) {
  const res = await gh(env.GH_TOKEN, `/repos/${env.GITHUB_REPOSITORY}/actions/workflows/dispatcher.yml/dispatches`, {
    method: 'POST', body: { ref: env.DISPATCH_REF || 'main', inputs: { dispatch: JSON.stringify(buildRequest(d)) } },
  }, fetchImpl);
  if (!res.ok) throw new Error(`dispatch -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

function sendTelegram(text, env) {
  if (!env.TG_BOT_TOKEN || !env.TG_ADMIN_CHAT_ID) { console.error('::warning::Telegram is not configured; report not sent'); return; }
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'send-telegram.js'), text], {
      stdio: 'inherit', timeout: FETCH_TIMEOUT_MS, env: { ...env, CHAT_ID: env.TG_ADMIN_CHAT_ID },
    });
  } catch (err) {
    console.error(`Failed to send Telegram notification: ${err.message}`);
  }
}

async function main(env = process.env, deps = {}) {
  const dryRun = env.DRY_RUN === 'true';
  const now = deps.now ? deps.now() : Date.now();
  const spec = (deps.loadSpecFile || loadSpecFile)();
  let allowed = repoScheduleRepos(spec);
  const narrow = (env.REPO_SCHEDULES_REPOS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (narrow.length) allowed = allowed.filter((r) => narrow.includes(r.toLowerCase()));
  if (!allowed.length) { console.log('repo_schedules.repos is empty: nothing to do.'); return { dispatched: [] }; }

  const privateKey = getPrivateKey(env);
  const repos = [];
  for (const repo of allowed) {
    let token;
    try {
      // Read-only, this repo only: contents + PRs.
      token = await (deps.mintToken || getInstallationToken)({
        appId: env.APP_ID, privateKey, targetRepo: repo, permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
      });
    } catch (err) {
      repos.push({ repo, defaultBranch: '', file: { error: `token: ${err.message}` }, prs: [] });
      continue;
    }
    repos.push(await readRepo(repo, token, deps));
  }
  for (const r of repos) if (r.file.error) console.error(`::warning::${r.repo}: ${r.file.error}; skipped this tick`);

  const store = deps.store || require('./manage-repo-schedules-state.js');
  const cfg = (deps.jobSettings || require('./lib/job-settings').jobSettings)('repo-schedules');
  const maxJobsPerTick = [Number(env.MAX_JOBS_PER_TICK), Number(cfg.max_jobs_per_tick), 5].find((n) => n > 0);
  let plan;
  if (dryRun) {
    plan = rs.planTick({ repos, state: await store.readState(), now, maxJobsPerTick });
  } else {
    // State is committed before anything is dispatched: a crash in between
    // loses one run, never doubles it.
    ({ plan } = await store.updateState((state) => {
      const p = rs.planTick({ repos, state, now, maxJobsPerTick });
      return { state: p.state, plan: p };
    }));
  }

  const reports = [...plan.reports];
  const dispatched = [];
  const failed = [];
  for (const d of plan.dispatches) {
    console.log(`${dryRun ? 'would dispatch' : 'dispatching'} ${d.key} (slot ${new Date(d.fire).toISOString()}, access ${d.access}, ${d.timeoutMinutes}m)`);
    if (dryRun) continue;
    try {
      await (deps.fireDispatch || fireDispatch)(d, env);
      dispatched.push(d.key);
    } catch (err) {
      console.error(`::error::${d.key}: ${err.message}`);
      failed.push(d.key);
      reports.push(`${d.key}: dispatch failed (${err.message}); this slot will not be retried`);
    }
  }
  if (failed.length) await store.updateState((state) => ({ state: failed.reduce(rs.markDispatchFailed, state) }));

  if (reports.length) {
    console.log(reports.join('\n'));
    if (!dryRun) sendTelegram(`repo-schedules:\n${reports.join('\n')}`, env);
  }
  return { dispatched, failed, reports };
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`::error::repo-schedules: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { main, readRepo, buildRequest, fireDispatch };
