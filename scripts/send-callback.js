const fs = require('fs');
const { getInstallationToken, getPrivateKey } = require('./mint-installation-token.js');

// Fires the callback requested through dispatch_agent: a workflow_dispatch of
// `callback.workflow` on `callback.repo` (both allowlisted by resolve-agent.js
// and read back from agent.json, which the detect-image job wrote) with small
// string inputs: status, run_url, pr, issue, branch, head_sha, context. Runs
// with `if: always()` so failure and cancellation are reported too.
//
// The payload is a hint: pr/branch/head_sha are looked up best-effort and may
// be empty; receivers must re-read GitHub state. Dispatched with the app's
// token (Actions: write on the callback repo), so the-intern itself is never
// re-triggered by it.
//
// Also fires the callbacks of the policy provider whose jurisdiction the run
// was in (agent.policy, written by resolve-policies.js): same inputs plus
// `event` (run_completed | pr_pushed | ci_failed | merge_conflict); status is
// `skipped` when the provider took the event over.
//
// Env: AGENT_FILE, RUN_RESULT (needs.handle.result), RUN_URL, APP_ID,
// APP_PRIVATE_KEY, DISPATCH_REF (optional; default: callback repo default branch).
const STATUSES = { success: 'success', cancelled: 'cancelled' };

function statusFrom(result) {
  // failure, skipped (the run never started) and anything unknown are failures.
  return STATUSES[result] || 'failure';
}

async function gh(url, token, init = {}) {
  const res = await fetch(`https://api.github.com${url}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'the-intern-bot',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${url} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

// Best effort: the PR the run worked on. `pr` given -> that PR; otherwise the
// newest PR by the bot in the target repo that references the issue.
async function findPr({ repo, pr, issue, botLogin }, token) {
  if (pr) return (await (await gh(`/repos/${repo}/pulls/${pr}`, token)).json());
  if (!issue) return null;
  const list = await (await gh(`/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=30`, token)).json();
  const ref = new RegExp(`(?:^|[^\\w])#${issue}(?!\\d)`);
  return list.find((p) => (p.user?.login || '').toLowerCase() === botLogin.toLowerCase() && ref.test(`${p.title}\n${p.body || ''}`)) || null;
}

// Provider callback events (agentic.yaml policy_providers.*.callbacks) for
// this run, given the PR state after it. `run_completed` is skipped when the
// provider took the event over (the-intern's agent never ran) or when the
// run's own dispatch callback already goes to the same workflow; `pr_pushed`
// fires when the PR's head is not the one the run started from.
function providerEvents(agent, cb, pr) {
  const pol = agent.policy;
  const d = agent.dispatch;
  const events = [];
  const wants = (e) => (cb.events || ['run_completed']).includes(e);
  const sameAsDispatch = d?.callback && d.callback.repo.toLowerCase() === cb.repo.toLowerCase() && d.callback.workflow === cb.workflow;
  if (wants('ci_failed') && agent.event_kind === 'ci_failure') events.push('ci_failed');
  if (wants('merge_conflict') && agent.event_kind === 'merge_conflict') events.push('merge_conflict');
  if (!pol.taken_over) {
    if (wants('pr_pushed') && pr?.head?.sha && pr.head.sha !== pol.start_head_sha) events.push('pr_pushed');
    if (wants('run_completed') && !sameAsDispatch) events.push('run_completed');
  }
  return events;
}

async function dispatchWorkflow({ repo, workflow, inputs, env, mint, appId, privateKey }) {
  const token = await mint({
    appId, privateKey,
    access: [{ repo, scope: 'read/write' }],
    permissions: { actions: 'write', metadata: 'read' },
  });
  let ref = env.DISPATCH_REF;
  if (!ref) ref = (await (await gh(`/repos/${repo}`, token)).json()).default_branch;
  await gh(`/repos/${repo}/actions/workflows/${workflow}/dispatches`, token, {
    method: 'POST',
    body: JSON.stringify({ ref, inputs }),
  });
  return ref;
}

async function sendCallback(env = process.env, { mint = getInstallationToken, findPrFn = findPr } = {}) {
  const agent = JSON.parse(fs.readFileSync(env.AGENT_FILE, 'utf8'));
  const d = agent.dispatch;
  const pol = agent.policy;
  const hasDispatchCallback = Boolean(d && d.callback);
  const providerCallbacks = pol ? (pol.callbacks || []) : [];
  if (!hasDispatchCallback && !providerCallbacks.length) {
    console.log('No callback requested.');
    return null;
  }
  const appId = env.APP_ID;
  const privateKey = getPrivateKey(env);

  // The PR the run worked on: the dispatch's (repo, pr/issue), else the
  // policy target's (repo, PR or issue).
  const repo = d?.repo || pol?.repo || '';
  const prNumber = d?.pr ?? (d ? null : pol?.pr) ?? null;
  const issue = d?.issue ?? (!d && !pol?.pr && agent.issue_number ? Number(agent.issue_number) : null);
  let pr = null;
  // Repo and issue/PR are optional in the request; without them there is nothing to look up.
  if (repo && (prNumber || issue)) try {
    const readToken = await mint({
      appId, privateKey,
      access: [{ repo, scope: 'read' }],
      permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
    });
    pr = await findPrFn({ repo, pr: prNumber, issue, botLogin: agent.bot_login || '' }, readToken);
  } catch (e) {
    console.error(`::warning::send-callback: could not look up the PR (${e.message}); sending without it`);
  }

  const base = (context) => ({
    status: statusFrom(env.RUN_RESULT),
    run_url: env.RUN_URL || '',
    pr: String(pr?.number ?? prNumber ?? ''),
    issue: String(issue ?? ''),
    branch: pr?.head?.ref || '',
    head_sha: pr?.head?.sha || '',
    context: JSON.stringify(context || {}),
  });

  let inputs = null;
  const errors = [];
  if (hasDispatchCallback) {
    inputs = base(d.context);
    try {
      const ref = await dispatchWorkflow({ repo: d.callback.repo, workflow: d.callback.workflow, inputs, env, mint, appId, privateKey });
      console.log(`Callback ${d.callback.repo}/${d.callback.workflow}@${ref}: status=${inputs.status} pr=${inputs.pr || '-'}`);
    } catch (e) {
      errors.push(e.message);
    }
  }

  // Provider callbacks: the same payload plus `event`; the context is the
  // provider's own jurisdiction context. One workflow_dispatch per event.
  const sent = [];
  for (const cb of providerCallbacks) {
    for (const event of providerEvents(agent, cb, pr)) {
      const pinputs = { ...base(pol.context), event };
      if (pol.taken_over) pinputs.status = 'skipped';
      try {
        const ref = await dispatchWorkflow({ repo: cb.repo, workflow: cb.workflow, inputs: pinputs, env, mint, appId, privateKey });
        console.log(`Provider callback ${pol.provider} ${cb.repo}/${cb.workflow}@${ref}: event=${event} status=${pinputs.status} pr=${pinputs.pr || '-'}`);
        sent.push(pinputs);
      } catch (e) {
        errors.push(`${pol.provider} ${event}: ${e.message}`);
      }
    }
  }
  if (errors.length) throw new Error(errors.join('; '));
  return hasDispatchCallback && !providerCallbacks.length ? inputs : { dispatch: inputs, provider: sent };
}

if (require.main === module) {
  sendCallback().catch((err) => {
    console.error(`::error::send-callback: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { sendCallback, statusFrom, findPr, providerEvents };
