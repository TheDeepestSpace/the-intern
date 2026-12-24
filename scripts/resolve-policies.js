const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const YAML = require('yaml');
const { POLICY_EVENT_KINDS } = require('./lib/agentic');
const { providersFor, validateIndex, evaluate, boundAccess, mergeAccess } = require('./lib/policy-providers');
const { fetchPromptFile } = require('./fetch-prompt-file');
const { getInstallationToken, getPrivateKey } = require('./mint-installation-token');

// Engine hook for policy providers (agentic.yaml `policy_providers`,
// the-intern/docs/policy-providers.md). Runs in dispatcher.yml's detect-image
// job right after resolve-agent.js, before any token is minted for the agent:
//
//   1. For a run with a repo/PR target (comment, ci_failure, merge_conflict,
//      review, dispatch), look up the PR's head branch (if the target is a PR).
//   2. Fetch the pinned jurisdiction index of every provider whose `targets`
//      cover the target repo or a repo in the agent's access (once per run;
//      cached for the agent-side scripts/policy-check.js).
//   3. Match the target. One provider claiming it: record its context, pinned
//      policy prompts (sha recorded), callbacks and the access grants its
//      entry asks for, bounded by `policies.access`, into AGENT_FILE.
//      More than one: fail (ambiguous, never merged).
//   4. A failed check (unreachable, malformed index, prompt fetch failure)
//      fails the run for `required: true` providers (fail closed; the
//      workflow's notify-failure pings Telegram) and is otherwise reported to
//      Telegram while the run goes on without that provider's policies.
//
// No provider covers the target = AGENT_FILE untouched, behaviour unchanged.
//
// Env: AGENT_FILE (read + rewritten), POLICY_FILE (cache out), APP_ID,
// APP_PRIVATE_KEY, TG_BOT_TOKEN/TG_ADMIN_CHAT_ID (optional, reports),
// GITHUB_OUTPUT. Outputs: access, taken_over, policy_provider, policy_callbacks.
const lc = s => String(s || '').toLowerCase();

async function ghJson(url, token) {
  const res = await fetch(`https://api.github.com${url}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'the-intern-bot' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

// The PR behind issue_number, or null when it is a plain issue.
async function lookupPr({ repo, number, token }) {
  const pr = await ghJson(`/repos/${repo}/pulls/${number}`, token);
  if (!pr) return null;
  return { number: pr.number, branch: pr.head?.ref || '', head_sha: pr.head?.sha || '' };
}

function telegramReport(text, env) {
  if (!env.TG_BOT_TOKEN || !env.TG_ADMIN_CHAT_ID) {
    console.log(`::warning::policy providers: Telegram not configured; report not sent: ${text}`);
    return;
  }
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'send-telegram.js'), text], {
      stdio: 'inherit', env: { ...env, CHAT_ID: env.TG_ADMIN_CHAT_ID },
    });
  } catch (e) {
    console.log(`::warning::policy providers: Telegram report failed (${e.message})`);
  }
}

function writeOutput(env, key, value) {
  if (!env.GITHUB_OUTPUT) return;
  fs.appendFileSync(env.GITHUB_OUTPUT, `${key}=${String(value ?? '').replace(/\n/g, ' ')}\n`);
}

const expand = (spec, ref) => spec.repos[ref] || ref;

async function resolvePolicies(env = process.env, deps = {}) {
  const {
    mint = getInstallationToken,
    fetchFile = fetchPromptFile,
    lookupPrFn = lookupPr,
    report = telegramReport,
  } = deps;
  const agentFile = env.AGENT_FILE || 'agent.json';
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
  const spec = agent.spec || {};
  const outputs = { access: JSON.stringify(agent.access || []), taken_over: 'false', policy_provider: '', policy_callbacks: 'false' };
  const cache = { target: null, applied: null, providers: [] };
  const finish = () => {
    if (env.POLICY_FILE) fs.writeFileSync(env.POLICY_FILE, JSON.stringify(cache, null, 2));
    for (const [k, v] of Object.entries(outputs)) writeOutput(env, k, v);
    return { outputs, cache, agent };
  };

  const repo = agent.target_repo || '';
  if (!POLICY_EVENT_KINDS.includes(agent.event_kind) || !repo || !Object.keys(spec.policy_providers || {}).length) return finish();

  // Providers to load: those that may claim the target, plus those covering
  // another repo the agent can reach (for the mid-run policy-check helper).
  const reachable = [repo, ...(agent.access || []).map(a => a.repo).filter(r => r && r !== '*')];
  const names = new Set();
  for (const r of reachable) for (const [n] of providersFor(spec, r)) names.add(n);
  if (!names.size) return finish();
  const claimants = new Set(providersFor(spec, repo).map(([n]) => n));

  const appId = env.APP_ID;
  const privateKey = getPrivateKey(env);
  const tokens = new Map();
  const tokenFor = async (r, permissions = { contents: 'read', metadata: 'read' }) => {
    const key = `${lc(r)}|${JSON.stringify(permissions)}`;
    if (!tokens.has(key)) tokens.set(key, await mint({ appId, privateKey, access: [{ repo: r, scope: 'read' }], permissions }));
    return tokens.get(key);
  };

  // 1. Target shape: PR (head branch) or issue / PR-less branch.
  const target = { repo, branch: null, pr: null, head_sha: null };
  let targetError = null;
  const number = agent.issue_number ? Number(agent.issue_number) : null;
  if (claimants.size) {
    if (number) {
      try {
        const pr = await lookupPrFn({ repo, number, token: await tokenFor(repo, { pull_requests: 'read', metadata: 'read' }) });
        if (pr) Object.assign(target, { branch: pr.branch || null, pr: pr.number, head_sha: pr.head_sha || null });
      } catch (e) {
        targetError = `could not look up ${repo}#${number} (${e.message})`;
      }
    } else {
      target.branch = agent.match?.values?.head_branch || null;
    }
  }
  cache.target = target;

  // 2. Pinned jurisdiction indexes and policy prompts, once per run.
  for (const name of names) {
    const p = spec.policy_providers[name];
    const file = p.jurisdiction.file;
    const entry = {
      provider: name,
      identity: p.identity,
      targets: p.targets.map(t => expand(spec, t)),
      jurisdiction: { repo: expand(spec, file.repo), path: file.path, ref: file.ref, sha: null },
      entries: [],
      prompts: [],
      error: null,
    };
    try {
      if (targetError && claimants.has(name)) throw new Error(targetError);
      const f = await fetchFile({ repo: entry.jurisdiction.repo, path: file.path, ref: file.ref, token: await tokenFor(entry.jurisdiction.repo) });
      entry.jurisdiction.sha = f.sha;
      let doc;
      try {
        doc = YAML.parse(f.text);
      } catch (e) {
        throw new Error(`jurisdiction index is not valid YAML/JSON (${e.message.split('\n')[0]})`);
      }
      entry.entries = validateIndex(doc);
      for (const pf of (p.policies || {}).prompts || []) {
        const prepo = expand(spec, pf.repo);
        const t = await fetchFile({ repo: prepo, path: pf.path, ref: pf.ref, token: await tokenFor(prepo) });
        entry.prompts.push({ repo: prepo, path: pf.path, ref: pf.ref, sha: t.sha, text: t.text });
      }
    } catch (e) {
      entry.error = e.message;
      entry.entries = [];
      entry.prompts = [];
    }
    cache.providers.push(entry);
  }

  // 3. Match the target; 4. failed checks.
  const { matches, unknown } = evaluate(spec, cache.providers, target);
  const failures = [];
  for (const name of unknown) {
    const ix = cache.providers.find(x => x.provider === name);
    const msg = `policy provider '${name}': jurisdiction check for ${repo}${target.pr ? `#${target.pr}` : ''} failed: ${ix.error}`;
    if (spec.policy_providers[name].required) failures.push(msg);
    else {
      console.log(`::warning::${msg}; running without its policies`);
      report(`⚠️ ${msg}. Running without its policies (provider not required).\nRun: ${env.RUN_URL || '(unknown)'}`, env);
    }
  }
  if (failures.length) throw new Error(`${failures.join('; ')} (required provider: run skipped)`);
  if (matches.length > 1) {
    throw new Error(`${repo}${target.pr ? `#${target.pr}` : ''} is claimed by more than one policy provider (${matches.map(m => m.provider).join(', ')}); refusing to merge policies`);
  }
  if (!matches.length) {
    console.log('Policy providers: target is in no provider\'s jurisdiction.');
    return finish();
  }

  const [{ provider: name, entry }] = matches;
  const p = spec.policy_providers[name];
  const ix = cache.providers.find(x => x.provider === name);
  const { granted, refused } = boundAccess(spec, p, entry.access);
  for (const r of refused) console.log(`::warning::policy provider '${name}': access ${r.scope} to ${r.repo} is outside policies.access; refused`);
  agent.access = mergeAccess(agent.access || [], granted);
  const takenOver = (p.takes_over || []).includes(agent.event_kind);
  agent.policy = {
    provider: name,
    identity: p.identity,
    context: entry.context,
    repo,
    branch: target.branch,
    pr: target.pr,
    start_head_sha: target.head_sha,
    jurisdiction: ix.jurisdiction,
    prompts: ix.prompts.map(({ text, ...rest }) => rest),
    access_granted: granted,
    access_refused: refused,
    callbacks: (p.callbacks || []).map(cb => ({ repo: expand(spec, cb.repo), workflow: cb.workflow, events: cb.events || ['run_completed'] })),
    taken_over: takenOver,
  };
  cache.applied = name;
  fs.writeFileSync(agentFile, JSON.stringify(agent, null, 2));
  outputs.access = JSON.stringify(agent.access);
  outputs.taken_over = String(takenOver);
  outputs.policy_provider = name;
  outputs.policy_callbacks = String(agent.policy.callbacks.length > 0);
  // Public log: provider name only (context, shas and prompts go to the private run log).
  console.log(`Policy providers: in the jurisdiction of '${name}'${takenOver ? ` (takes over ${agent.event_kind}: the-intern's own agent is skipped)` : ''}.`);
  return finish();
}

if (require.main === module) {
  resolvePolicies().catch((err) => {
    console.error(`::error::resolve-policies: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { resolvePolicies, lookupPr };
