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
// (/tmp/model.txt), MODEL.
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

// Fly.io broker note (the-intern/docs/fly-broker.md): only when the worker
// enabled Fly for this run (FLY_STATUS_FILE, written by fly-broker.js register).
function flyBlock(env) {
  let st = null;
  try { st = JSON.parse(readOr(env.FLY_STATUS_FILE, '') || 'null'); } catch { st = null; }
  if (!st || !st.enabled) return '';
  const lines = [
    `Fly.io: this repo's Fly org (${st.org}) is reachable through the \`intern-fly\` command (run \`intern-fly help\`). Use it when debugging: \`intern-fly apps\`, \`status <app>\`, \`crash <app>\`, \`logs <app>\`, \`releases <app>\`. There is no Fly token and no flyctl login; don't look for one.`,
  ];
  if (st.level === 'write') {
    lines.push(`You have write access for this run, limited to apps named ${st.write_prefix} or ${st.write_prefix}-<suffix> (create/destroy apps, create/start/stop/restart/scale/destroy machines; at most ${st.limits?.max_apps_per_pr} apps and ${st.limits?.max_machines_per_pr} machines). Production apps, secrets and volumes stay read-only. Destroy what you no longer need.`);
  } else {
    lines.push(`Your access is read-only. If the task needs a write (a test app/machine for this PR), don't work around it: comment on this issue/PR with what you need (op, app, why) and stop; the owner re-dispatches with \`fly=write\`.`);
  }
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
  prompt += flyBlock(env);
  // Reviewers are read-only and report through the harness: the shared style
  // (open PRs, request reviews, post comments) and the author's prior-run
  // summary would only pull them off the task.
  const isReviewer = /^reviewer(_|$)/.test(agent.agent || '');
  if (style.trim() && !isReviewer) prompt += `${style}\n\n`;
  prompt += specageBlock(agent);
  if (prior.trim() && !isReviewer) prompt += `Previous work summary on this issue/PR:\n${prior}\n\n`;
  let body = request;
  if (agent.dispatch?.prompt_source) {
    body = readOr(env.PROMPT_FILE_TEXT);
    const src = agent.dispatch.prompt_source;
    if (!body.trim()) throw new Error(`dispatch prompt ${src.repo}/${src.path}@${src.ref} was not fetched (PROMPT_FILE_TEXT)`);
  }
  prompt += `New request:\n${body}`;

  fs.writeFileSync(env.OUT_FILE || '/tmp/prompt.txt', prompt);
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

module.exports = { assemble, specageBlock, accessLine, dispatchBlock, actionsBlock, flyBlock };
