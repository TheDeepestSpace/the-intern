// Runs in dispatcher.yml's handle job after a bot session finishes: when that
// session opened or pushed to a PR, fire the `reviewer` agent for it
// (workflow_dispatch of dispatcher.yml with agent=reviewer, system
// credentials). Only cheap pre-checks live here; prepare-review.js (trusted,
// before the reviewer run) owns the real gates: draft, stale/duplicate head,
// round limit, coverage. Reviewer sessions never trigger a review (no loop).
//
// A PR counts as touched by this session when it is bot-authored, open, and
// its head commit was committed at/after RUN_STARTED_AT.
//
// Env: AGENT_FILE, GH_TOKEN (the session token), TARGET_REPO, RUN_STARTED_AT,
// BACKEND (the session's backend = the PR author's), RESULT_FILE,
// APP_ID/APP_PRIVATE_KEY/GITHUB_REPOSITORY/DISPATCH_REF/WORKFLOW_FILE (dispatch).
const fs = require('fs');
const { gh } = require('./lib/gh-rest.js');
const pr = require('./lib/pr-review.js');
const { readResultText } = require('./handle-agent-outcome.js');

const MAX_CANDIDATES = 5;

async function trigger(env = process.env, deps = {}) {
  const api = deps.gh || ((p, o) => gh(env.GH_TOKEN, p, o));
  const dispatch = deps.dispatchAgent || require('./execute-actions.js').dispatchAgent;
  const agent = JSON.parse(fs.readFileSync(env.AGENT_FILE, 'utf8'));
  const repo = env.TARGET_REPO;
  const started = Date.parse(env.RUN_STARTED_AT || '');
  if (!repo || Number.isNaN(started)) return { fired: [], reason: 'no repo or start time' };
  if (/^reviewer(_|$)/.test(agent.agent)) return { fired: [], reason: 'reviewer session' };
  if (agent.job || agent.trigger === 'schedule' || agent.trigger === 'telegram') return { fired: [], reason: 'not a PR-working session' };
  if ((deps.readResultText || readResultText)(env.RESULT_FILE).isError) return { fired: [], reason: 'session failed' };

  const cfg = pr.reviewConfig(agent.spec);
  const botLogin = agent.spec?.bot || pr.BOT;
  const list = await api(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=30`);
  const fired = [];
  let checked = 0;
  for (const p of list) {
    if (Date.parse(p.updated_at) < started) break; // sorted by updated desc
    if (p.draft || !pr.coverage({ cfg, repo, pr: p, botLogin }).covered) continue;
    if (++checked > MAX_CANDIDATES) break;
    const commit = await api(`/repos/${repo}/commits/${p.head.sha}`);
    if (Date.parse(commit.commit?.committer?.date) < started) continue; // not pushed by this session
    await dispatch({ agent: 'reviewer', parameters: { repo, pr_number: p.number, author_backend: String(env.BACKEND || '').toLowerCase() } }, env, deps.mint);
    fired.push(p.number);
    console.log(`Requested review of ${repo}#${p.number}`);
  }
  return { fired };
}

if (require.main === module) {
  // Never fail the job over this: the session itself already succeeded.
  trigger().then((r) => console.log(JSON.stringify(r))).catch((e) => console.error(`::warning::trigger-pr-review: ${e.message}`));
}
module.exports = { trigger };
