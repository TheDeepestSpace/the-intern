const fs = require('fs');
const path = require('path');

// Builds the agent prompt (/tmp/prompt.txt) for dispatcher.yml and
// specage.yml from the agent resolved by resolve-agent.js (AGENT_FILE) plus
// the runtime-assembled parts that are not representable in agentic.yaml:
// the token's access list, the workspace-restore note, the inline-review-
// thread reply rule, the dispatch_agent block, the declared actions, shared-style.md,
// the prior-run summary and finally "New request:" + the request text.
// Runs in the trusted root context before run_as_dev.sh is generated, so the
// untrusted request text only ever reaches the agent through a file.
//
// Env: AGENT_FILE, CLEAN_PROMPT_FILE, PROMPT_FILE_TEXT (fetched prompt_file,
// when the agent has one), STYLE_FILE, PRIOR_SUMMARY_FILE, WORKSPACE_RESTORED,
// AGENT_ACTIONS_FILE, SCRIPTS_DIR, OUT_FILE (/tmp/prompt.txt), MODEL_OUT_FILE
// (/tmp/model.txt), MODEL, POLICY_FILE (resolve-policies.js cache, optional),
// POLICY_CACHE_OUT (/tmp/policy-cache.json, read by policy-check.js).
const readOr = (file, fallback = '') => {
  if (!file) return fallback;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
};

function accessLine(access) {
  if (!access.length) return 'Your token has access to no repositories.';
  if (access.some((a) => a.repo === '*')) return 'Your token has read/write access to every repository the app is installed in.';
  const parts = access.map((a) => `${a.repo} (${a.scope})`);
  return `Repositories your token can access: ${parts.join(', ')}. Anything else is out of reach by design; do not try to widen it.`;
}

// Context for a run started through the generic dispatch_agent entrypoint:
// who asked, the retry counters and opaque context, and what to do with the
// issue / existing PR.
function dispatchBlock(agent) {
  const d = agent.dispatch;
  if (!d) return '';
  const lines = [`This run was dispatched by ${d.caller} (dispatch_agent), attempt ${d.attempt} of ${d.max_attempts}.`];
  if (!d.repo) {
    lines.push('No target repo, issue or PR was given; take them from the request below, within your access.');
  } else if (d.pr) {
    lines.push(`Fix this in place on existing PR #${d.pr} of ${d.repo}: check out its branch (gh pr checkout ${d.pr}), amend/add commits and push to that same branch. Do not open a new PR.`);
  } else if (d.issue) {
    lines.push(`The work is for issue #${d.issue} of ${d.repo}; open a single PR that references it.`);
  } else {
    lines.push(`The target repo is ${d.repo}; no issue or PR was given, so take any from the request below.`);
  }
  lines.push(`Caller context (opaque JSON, echoed back to the caller when the run ends): ${JSON.stringify(d.context)}`);
  return `${lines.join('\n')}\n\n`;
}

// Specage-flavoured agents (specage_planner, specage_reviewer, ci_fixer_specage,
// ...) must not request or assign a human reviewer: the specage reviewer agent
// handles review/merge. Placed after shared-style.md so it overrides its
// default "request a review from TheDeepestSpace" rule.
const isSpecageAgent = (agent) => /(^|[_-])specage([_-]|$)/.test(agent.agent || '');
function specageBlock(agent) {
  if (!isSpecageAgent(agent)) return '';
  let out = 'Specage override (takes precedence over the style rules above): when you open a pull request, do NOT request a human review (no `--reviewer`) and do not assign anyone. The specage reviewer agent handles review and merge.\n\n';
  // Shared re-review step for every worker that may push to a specage/* PR.
  // The planner (dispatches the implementer) and the reviewer itself are excluded.
  if (!/(^|[_-])(planner|reviewer)$/.test(agent.agent || '')) {
    out += 'Re-request review (specage): only if you successfully created a new PR (always request the initial review of its head) or your push to an existing PR moved its head to a new SHA (compare `git rev-parse HEAD` / `gh pr view <PR> --json headRefOid` with the head before you started; apply this comparison to existing PRs only), request a review of that head: push a commit whose message is `review <owner/repo>#<PR number>` to the `specages/<project>/review` branch of the specage data repo (project and data_repo are in `.specage/config.yaml`), so specage_reviewer runs on that head SHA. Once per head SHA: skip it if the review branch already has such a commit for this PR since your push, or if nothing was pushed, the push failed, or (existing PR) the head SHA is unchanged (no loops).\n\n';
  }
  if (/(^|[_-])planner$/.test(agent.agent || '')) {
    out += 'Existing PRs (specage): when a PR already exists for a claim/issue, never use "dispatch agent to implement issue" (that would open a duplicate PR). Instead use "dispatch agent to fix CI on existing PR", "dispatch agent to fix merge conflicts on existing PR" or "dispatch agent to re-review existing PR" with the PR number; they push to the PR\'s existing head branch. Do not refuse a CI-fix, conflict-fix or re-review request for lack of a dispatch option.\n\n';
  }
  return out;
}

const readJson = (file) => {
  const text = readOr(file, '');
  return text.trim() ? JSON.parse(text) : null;
};

// Policy providers (agentic.yaml `policy_providers`, resolved by
// resolve-policies.js): when the target is in a provider's jurisdiction, its
// pinned policy prompts and opaque context. Placed after shared-style.md so
// the provider's rules take precedence over the generic style rules; they can
// never widen access (the token is already minted from the bounded list).
function policyBlock(agent, cache) {
  const pol = agent.policy;
  if (!pol) return '';
  const ix = (cache?.providers || []).find((p) => p.provider === pol.provider);
  const texts = (ix?.prompts || []).map((p) => p.text.trim()).filter(Boolean);
  const where = `${pol.repo}${pol.pr ? `#${pol.pr}` : ''}${pol.branch ? ` (branch ${pol.branch})` : ''}`;
  const lines = [
    `Policy provider override (takes precedence over the style rules above, but never widens your access): ${where} is under the jurisdiction of policy provider '${pol.provider}' (${pol.identity}). Follow its policies below for all work on it.`,
    `Provider context (opaque JSON from the provider's jurisdiction check): ${JSON.stringify(pol.context || {})}`,
  ];
  if (texts.length) lines.push('', ...texts.flatMap((t) => [t, '']));
  return `${lines.join('\n').trimEnd()}\n\n`;
}

// Mid-run check for branches/PRs the agent creates itself.
function policyCheckBlock(cache, env) {
  if (!cache || !(cache.providers || []).length) return '';
  const scriptsDir = env.SCRIPTS_DIR || path.join(__dirname);
  return `Policy check: before you push to or open a PR from a branch other than this run's target (another repo, or a new branch), run \`node ${path.join(scriptsDir, 'policy-check.js')} <owner/repo> [<pr number>|<branch>]\`. Exit 0 = in a policy provider's jurisdiction: follow the policies it prints for that work. Exit 1 = not in any jurisdiction. Exit 2 = unknown (check failed): do not push there; say so in your comment.\n\n`;
}

function actionsBlock(agent, env) {
  const actions = agent.actions || [];
  if (!actions.length) return '';
  const scriptsDir = env.SCRIPTS_DIR || path.join(__dirname);
  const file = env.AGENT_ACTIONS_FILE || '/tmp/agent-actions.jsonl';
  const lines = [
    'Actions you may request from the system (executed with the system\'s own credentials after you finish, each validated against agentic.yaml):',
  ];
  for (const a of actions) {
    const params = Object.entries(a.parameters || {}).map(([k, t]) => `${k}=<${t}>`).join(' ');
    lines.push(`- "${a.name}"${params ? ` with ${params}` : ''}: run \`node ${path.join(scriptsDir, 'emit-action.js')} "${a.name}"${params ? ` ${params}` : ''}\``);
  }
  lines.push(`Each call appends one request to ${file}; nothing happens until the run ends. Only these actions exist; anything else is ignored and reported.`);
  return `${lines.join('\n')}\n\n`;
}

function assemble(env = process.env) {
  const agent = JSON.parse(readOr(env.AGENT_FILE, '') || 'null');
  if (!agent) throw new Error('AGENT_FILE is missing or empty');
  const request = readOr(env.CLEAN_PROMPT_FILE);
  const style = readOr(env.STYLE_FILE);
  const prior = readOr(env.PRIOR_SUMMARY_FILE);
  const workspaceRestored = env.WORKSPACE_RESTORED === 'true';
  const repo = agent.target_repo || agent.repo || '';
  const issue = agent.issue_number || '';
  const commentId = agent.comment_id || '';

  let head;
  if (agent.prompt_file) {
    head = readOr(env.PROMPT_FILE_TEXT);
    if (!head.trim()) throw new Error(`prompt_file ${agent.prompt_file.repo}/${agent.prompt_file.path} was not fetched (PROMPT_FILE_TEXT)`);
  } else {
    head = agent.prompt || '';
  }
  let prompt = head.trimEnd() + '\n\n';
  for (const snippet of agent.prompt_append || []) prompt += `${snippet.trim()}\n\n`;
  prompt += `${accessLine(agent.access || [])}\n\n`;
  if (workspaceRestored) {
    prompt += `Work from a previous incomplete run on this issue was restored into this checkout. It may be local commits that were never pushed, uncommitted working-tree changes, or both. Run 'git status' and 'git log' first, then continue, commit, or discard as appropriate.\n\n`;
  }
  if (agent.event_type === 'pull_request_review_comment' && commentId) {
    prompt += `This request came from an inline PR review comment that is part of a review thread (comment id ${commentId}). You must reply within that same thread using:\ngh api -X POST repos/${repo}/pulls/${issue}/comments/${commentId}/replies -f body="..."\nrather than 'gh pr comment' / 'gh issue comment', which posts a new general PR comment and breaks thread continuity.\n\n`;
  }
  prompt += dispatchBlock(agent);
  prompt += actionsBlock(agent, env);
  // Reviewers are read-only and report through the harness: the shared style
  // (open PRs, request reviews, post comments) and the author's prior-run
  // summary would only pull them off the task.
  const isReviewer = /^reviewer(_|$)/.test(agent.agent || '');
  if (style.trim() && !isReviewer) prompt += `${style}\n\n`;
  prompt += specageBlock(agent);
  const policyCache = readJson(env.POLICY_FILE);
  prompt += policyBlock(agent, policyCache);
  prompt += policyCheckBlock(policyCache, env);
  if (prior.trim() && !isReviewer) prompt += `Previous work summary on this issue/PR:\n${prior}\n\n`;
  let body = request;
  if (agent.dispatch?.prompt_source) {
    body = readOr(env.PROMPT_FILE_TEXT);
    const src = agent.dispatch.prompt_source;
    if (!body.trim()) throw new Error(`dispatch prompt ${src.repo}/${src.path}@${src.ref} was not fetched (PROMPT_FILE_TEXT)`);
  }
  prompt += `New request:\n${body}`;

  fs.writeFileSync(env.OUT_FILE || '/tmp/prompt.txt', prompt);
  if (policyCache && env.POLICY_CACHE_OUT) fs.writeFileSync(env.POLICY_CACHE_OUT, JSON.stringify(policyCache));
  // Provenance for the (private) run log: which pinned provider files this run used.
  if (agent.policy) {
    const pol = agent.policy;
    const f = (x) => `${x.repo}:${x.path}@${x.ref} (${x.sha})`;
    console.log(`Policy provider '${pol.provider}': jurisdiction ${f(pol.jurisdiction)}; prompts ${(pol.prompts || []).map(f).join(', ') || 'none'}; access granted ${JSON.stringify(pol.access_granted || [])}, refused ${JSON.stringify(pol.access_refused || [])}; context ${JSON.stringify(pol.context || {})}`);
  }
  // Raw MODEL value, written here (trusted root context, before run_as_dev.sh
  // is generated) so the generated script can read it into a shell variable
  // rather than the value ever being interpolated directly into a command
  // string — same reasoning as /tmp/prompt.txt.
  fs.writeFileSync(env.MODEL_OUT_FILE || '/tmp/model.txt', env.MODEL || agent.model || '');
  return prompt;
}

if (require.main === module) {
  try {
    assemble();
  } catch (err) {
    console.error(`::error::assemble-prompt: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { assemble, specageBlock, accessLine, dispatchBlock, actionsBlock, policyBlock, policyCheckBlock };
