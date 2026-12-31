// Trusted post-run step for the reviewer agents, run in dispatcher.yml's
// handle job after the (read-only) session. Turns /tmp/review-findings.json
// into ONE GitHub PR review (event COMMENT, summary body + an inline thread on
// each finding that sits on a diff line) and the `the-intern review` check run
// (red on blocking findings, green otherwise, findings as annotations).
//
// Only this script may add the bot mention: when there are blocking findings
// and the round is under the limit the review body carries it, so the existing
// comment relay dispatches the fix. Model-written text is sanitised first.
// A missing/unparsable findings file or a stale head never leaves the check
// hanging: a neutral result is posted instead.
//
// Env: GH_TOKEN, TARGET_REPO, ISSUE_NUMBER (PR), HEAD_SHA, ROUND, MAX_ROUNDS,
// REVIEWER_BACKEND, REVIEWER_MODEL, FINDINGS_FILE (default /tmp/review-findings.json).
const { readAgentFile } = require('./lib/agent-file.js');
const { gh } = require('./lib/gh-rest.js');
const pr = require('./lib/pr-review.js');
const { withHeader } = require('./lib/comment-header.js');

function readFindings(file) {
  try {
    return pr.normalizeFindings(JSON.parse(readAgentFile(file, { maxBytes: 8 * 1024 * 1024 })));
  } catch {
    return null;
  }
}

async function diffLinesFor(api, repo, number) {
  const lines = {};
  for (let page = 1; page <= 10; page++) {
    const files = await api(`/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
    for (const f of files) lines[f.filename] = pr.patchLines(f.patch);
    if (files.length < 100) break;
  }
  return lines;
}

async function post(env = process.env, deps = {}) {
  const api = deps.gh || ((p, o) => gh(env.GH_TOKEN, p, o));
  const repo = env.TARGET_REPO;
  const number = Number(env.ISSUE_NUMBER);
  const headSha = env.HEAD_SHA;
  const round = Number(env.ROUND) || 1;
  const max = Number(env.MAX_ROUNDS) || pr.DEFAULT_MAX_ROUNDS;
  const reviewer = { backend: env.REVIEWER_BACKEND || 'codex', model: env.REVIEWER_MODEL || '' };
  const check = (payload) => api(`/repos/${repo}/check-runs`, { method: 'POST', body: payload });

  const parsed = readFindings(env.FINDINGS_FILE || '/tmp/review-findings.json');
  if (!parsed) {
    await check(pr.skippedCheckPayload({ headSha, reason: 'the reviewer session produced no usable findings (see the run log); comment `@the-intern-bot review` to retry' }));
    return { posted: false, reason: 'no-findings' };
  }

  const pull = await api(`/repos/${repo}/pulls/${number}`);
  if (pull.state !== 'open' || pull.head.sha !== headSha) {
    // A newer head gets its own review round; this one would be stale noise.
    await check(pr.skippedCheckPayload({ headSha, reason: 'superseded by a newer commit' }));
    return { posted: false, reason: 'stale-head' };
  }

  const diffLines = await diffLinesFor(api, repo, number);
  const review = pr.buildReview({ summary: parsed.summary, findings: parsed.findings, reviewer, round, max, diffLines });
  const body = withHeader(review.body, reviewer);
  const payload = { commit_id: headSha, event: review.event, body, comments: review.comments };
  try {
    try {
      await api(`/repos/${repo}/pulls/${number}/reviews`, { method: 'POST', body: payload });
    } catch (e) {
      if (e.status !== 422 || !review.comments.length) throw e;
      // One bad anchor rejects the whole review: fall back to a body-only
      // review that lists every finding, so nothing is lost.
      const flat = pr.buildReview({ summary: parsed.summary, findings: parsed.findings, reviewer, round, max, diffLines: {} });
      await api(`/repos/${repo}/pulls/${number}/reviews`, { method: 'POST', body: { commit_id: headSha, event: flat.event, body: withHeader(flat.body, reviewer), comments: [] } });
    }
  } catch (e) {
    // Never leave a required check hanging because the review POST failed.
    await check(pr.skippedCheckPayload({ headSha, reason: 'the review could not be posted (see the run log)' })).catch(() => {});
    throw e;
  }
  await check(pr.checkRunPayload({ findings: parsed.findings, headSha, reviewer, round, max }));
  return { posted: true, wake: review.wake, blocking: parsed.findings.filter((f) => f.blocking).length };
}

if (require.main === module) {
  post().then((r) => console.log(JSON.stringify(r))).catch((e) => { console.error(`::error::post-review: ${e.message}`); process.exit(1); });
}
module.exports = { post, readFindings };
