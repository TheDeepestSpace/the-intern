// pull_request_target gate (pr-review-gate.yml) so the required
// `the-intern review` check exists on EVERY PR head:
//   - PR the reviewer does not review (human/non-bot author, uncovered branch)
//       -> neutral "skipped" check run on the head, posted with the App token
//          (GITHUB_TOKEN when the App secrets are unavailable, e.g. Dependabot).
//   - bot PR marked ready for review, or a bot PR pushed to by someone other
//     than the bot (an owner push; bot sessions request their own review when
//     they finish) -> fire the `reviewer` agent. prepare-review.js applies the
//     real gates (draft, duplicate head, round limit) and posts a neutral check
//     itself whenever it skips.
// Reads only the event payload; never checks out or runs PR code.
//
// Env: GITHUB_EVENT_PATH, GITHUB_TOKEN, APP_ID/APP_PRIVATE_KEY (optional),
// GITHUB_REPOSITORY, DISPATCH_REF; the spec is the default branch's agentic.yaml
// (pull_request_target checks out the base, never the PR head).
const fs = require('fs');
const { gh } = require('./lib/gh-rest.js');
const pr = require('./lib/pr-review.js');
const { loadSpecFile } = require('./lib/agentic-yaml.js');
const { getInstallationToken, getPrivateKey } = require('./mint-installation-token.js');

async function gate(env = process.env, deps = {}) {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const spec = deps.spec || loadSpecFile(env.AGENTIC_FILE || undefined);
  const repo = env.GITHUB_REPOSITORY;
  const pull = event.pull_request;
  const cfg = pr.reviewConfig(spec);
  const botLogin = spec.bot || pr.BOT;
  const cov = pr.coverage({ cfg, repo, pr: pull, botLogin });

  if (!cov.covered) {
    let token = env.GITHUB_TOKEN;
    if (env.APP_ID && getPrivateKey(env)) {
      try {
        token = await (deps.mint || getInstallationToken)({
          appId: env.APP_ID, privateKey: getPrivateKey(env),
          access: [{ repo, scope: 'read/write' }], permissions: { checks: 'write', metadata: 'read' },
        });
      } catch (e) {
        console.error(`::warning::App token unavailable (${e.message}); using GITHUB_TOKEN`);
      }
    }
    const api = deps.gh || ((p, o) => gh(token, p, o));
    await api(`/repos/${repo}/check-runs`, { method: 'POST', body: pr.skippedCheckPayload({ headSha: pull.head.sha, reason: cov.reason }) });
    return { action: 'skipped-check', reason: cov.reason };
  }

  const sender = String(event.sender?.login || '').toLowerCase();
  const byBot = sender === `${botLogin}[bot]`.toLowerCase();
  const wanted = event.action === 'ready_for_review' || (event.action === 'synchronize' && !byBot);
  if (!wanted || pull.draft) return { action: 'none' };
  await (deps.dispatchAgent || require('./execute-actions.js').dispatchAgent)(
    { agent: 'reviewer', parameters: { repo, pr_number: pull.number, author_backend: '' } },
    { ...env, DISPATCH_REF: env.DISPATCH_REF || pull.base.repo.default_branch }, deps.mint
  );
  return { action: 'dispatched' };
}

if (require.main === module) {
  gate().then((r) => console.log(JSON.stringify(r))).catch((e) => { console.error(`::error::pr-review-gate: ${e.message}`); process.exit(1); });
}
module.exports = { gate };
