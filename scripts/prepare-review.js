// Trusted pre-run step for the reviewer agents (reviewer, reviewer_manual),
// run in dispatcher.yml's detect-image job. Decides whether this run reviews
// at all, claims the review round, and picks the reviewer backend/model:
//   - not a bot PR / uncovered repo or branch / closed  -> skip + neutral check
//   - draft                                              -> skip (neutral check)
//   - round limit reached                                -> skip, one-time limit comment, neutral check
//   - head already reviewed (duplicate)                  -> skip silently
//   - otherwise                                          -> review: outputs backend, model, round, max_rounds, head_sha
// The reviewer backend is the other one from the PR author's session, read from
// the author_backend param (set by trigger-pr-review.js), else from the hidden
// marker of the PR body (#382). Writes GITHUB_OUTPUT: review_skip, review_reason,
// backend, model, round, max_rounds, head_sha, author_backend.
//
// Env: AGENT_FILE (agent.json), GH_TOKEN (token with PR/issue/checks write),
// GITHUB_OUTPUT, DATA_REPO_TOKEN (round state).
const fs = require('fs');
const { gh } = require('./lib/gh-rest.js');
const pr = require('./lib/pr-review.js');
const rounds = require('./manage-review-rounds.js');

function out(env, key, value) {
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${key}=${String(value ?? '').replace(/\n/g, ' ')}\n`);
}

async function prepare(env = process.env, deps = {}) {
  const api = deps.gh || ((p, o) => gh(env.GH_TOKEN, p, o));
  const claim = deps.claim || ((a) => rounds.claim(a));
  const agent = JSON.parse(fs.readFileSync(env.AGENT_FILE, 'utf8'));
  const repo = agent.repo || agent.target_repo;
  const number = Number(agent.issue_number);
  const manual = agent.agent === 'reviewer_manual';
  const cfg = pr.reviewConfig(agent.spec);
  const botLogin = agent.spec?.bot || pr.BOT;
  const result = (r) => { for (const [k, v] of Object.entries(r)) out(env, k, v); return r; };

  const skipCheck = async (headSha, reason) => {
    if (headSha) await api(`/repos/${repo}/check-runs`, { method: 'POST', body: pr.skippedCheckPayload({ headSha, reason }) });
  };

  const pull = await api(`/repos/${repo}/pulls/${number}`);
  if (pull.state !== 'open') return result({ review_skip: 'true', review_reason: 'closed' });
  const headSha = pull.head.sha;
  const cov = pr.coverage({ cfg, repo, pr: pull, botLogin });
  if (!cov.covered) {
    await skipCheck(headSha, cov.reason);
    return result({ review_skip: 'true', review_reason: cov.reason });
  }
  const gate = pr.shouldReview({ draft: pull.draft, headSha, latestHeadSha: headSha });
  if (!gate.review) {
    await skipCheck(headSha, gate.reason === 'draft' ? 'draft PR (reviewed once it is ready for review)' : gate.reason);
    return result({ review_skip: 'true', review_reason: gate.reason });
  }

  const decision = await claim({ repo, pr: number, headSha, max: cfg.max_rounds, manual });
  if (decision.action === 'duplicate') return result({ review_skip: 'true', review_reason: 'duplicate' });
  if (decision.action === 'limit') {
    if (decision.announce) {
      await api(`/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: { body: pr.limitComment({ max: cfg.max_rounds }) } });
    }
    await skipCheck(headSha, `review depth limit reached (${cfg.max_rounds} rounds); owner decision needed`);
    return result({ review_skip: 'true', review_reason: 'limit' });
  }

  const params = agent.params || {};
  const authorBackend = String(params.author_backend || (pr.parseAuthorMarker(pull.body) || {}).backend || '').toLowerCase();
  const picked = pr.pickReviewerConfig(authorBackend, cfg.reviewers);
  // Owner overrides on the comment (`@the-intern-bot review backend=x model=y`) win.
  const backend = params.backend || picked.backend;
  const model = params.model || (params.backend && params.backend !== picked.backend ? 'default' : picked.model);
  return result({
    review_skip: 'false', review_reason: '', backend, model,
    round: decision.round, max_rounds: cfg.max_rounds, head_sha: headSha, author_backend: authorBackend,
  });
}

if (require.main === module) {
  prepare().catch((e) => { console.error(`::error::prepare-review: ${e.message}`); process.exit(1); });
}
module.exports = { prepare };
