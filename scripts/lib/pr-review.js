// Pure logic for the auto-reviewer of the-intern PRs (issue #383): reviewer
// selection, the per-PR round counter + depth limit, no-self-trigger
// sanitising, the check-run payload and the review/limit comments. No I/O
// here; manage-review-rounds.js persists the counter on a the-intern-data branch.

const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_REVIEWER_MAP = { claude: 'codex', codex: 'claude' };
const CHECK_NAME = 'the-intern review';
const BOT = 'the-intern-bot';
const MAX_ANNOTATIONS = 50; // GitHub accepts 50 per check-run request

const keyFor = (repo, pr) => `${String(repo).toLowerCase()}#${pr}`;

// Reads the hidden marker from #382 (`<!-- the-intern: backend=x model=y -->`).
function parseAuthorMarker(text) {
  const m = /<!--\s*the-intern:([^>]*?)-->/.exec(String(text ?? ''));
  if (!m) return null;
  const out = {};
  for (const [, k, v] of m[1].matchAll(/(\w+)=(\S+)/g)) out[k] = v;
  return out.backend ? out : null;
}

// Different backend from the author. Unknown author -> the default reviewer.
function pickReviewer(authorBackend, map = DEFAULT_REVIEWER_MAP) {
  const merged = { ...DEFAULT_REVIEWER_MAP, ...map };
  const a = String(authorBackend ?? '').toLowerCase();
  return merged[a] || merged.default || 'codex';
}

// Loop safety: nothing a review posts may wake the author session. Neutralises
// every `@the-intern-bot` mention (including `[bot]` form) with a zero-width
// space after the `@`, and removes any author-style marker.
function sanitizeNoWake(text) {
  return String(text ?? '')
    .replace(/<!--\s*the-intern:[^>]*-->/g, '')
    .replace(/@(the-intern-bot)/gi, '@​$1');
}

function wouldWake(text) {
  return new RegExp(`@${BOT}`, 'i').test(String(text ?? ''));
}

// Gate for starting a review. Pure: pass the PR facts and stored state.
function shouldReview({ draft, headSha, latestHeadSha }) {
  if (draft) return { review: false, reason: 'draft' };
  if (latestHeadSha && headSha && latestHeadSha !== headSha) return { review: false, reason: 'stale-head' };
  return { review: true };
}

// Claims the next review round for a PR. entries: [{key, rounds, lastHeadSha, limitNotified}].
// `manual` (owner `@the-intern-bot review`) runs one more round past the limit
// and resets the counter to start a fresh budget — documented in the README.
function beginRound(entries, { repo, pr, headSha, max = DEFAULT_MAX_ROUNDS, manual = false, now = Date.now() }) {
  const key = keyFor(repo, pr);
  const prev = entries.find((e) => e.key === key);
  const rounds = prev ? prev.rounds : 0;
  const at = new Date(now).toISOString();
  const put = (e) => (prev ? entries.map((x) => (x.key === key ? e : x)) : [...entries, e]);

  if (prev && prev.lastHeadSha && prev.lastHeadSha === headSha && !manual && prev.reviewing !== false) {
    return { entries, action: 'duplicate', round: rounds };
  }
  if (!manual && rounds >= max) {
    const announce = !(prev && prev.limitNotified);
    const entry = { ...prev, key, rounds, limitNotified: true, updatedAt: at };
    return { entries: put(entry), action: 'limit', round: rounds, announce };
  }
  const nextRound = manual ? 1 : rounds + 1;
  const entry = { key, rounds: nextRound, lastHeadSha: headSha, limitNotified: false, updatedAt: at };
  return { entries: put(entry), action: 'review', round: nextRound };
}

// Auto-fix is dispatched only for blocking findings and only while the next
// push can still be reviewed (otherwise the fix would never get re-checked).
function shouldAutoFix(findings, { round, max = DEFAULT_MAX_ROUNDS }) {
  const blocking = (findings || []).some((f) => f.blocking);
  return blocking && round < max;
}

function checkRunPayload({ findings = [], headSha, reviewer, round, max }) {
  const blocking = findings.filter((f) => f.blocking);
  const annotations = findings
    .filter((f) => f.path && f.line)
    .slice(0, MAX_ANNOTATIONS)
    .map((f) => ({
      path: f.path,
      start_line: f.line,
      end_line: f.endLine || f.line,
      annotation_level: f.blocking ? 'failure' : 'warning',
      message: sanitizeNoWake(f.message),
      title: sanitizeNoWake(f.title || (f.blocking ? 'Blocking' : 'Non-blocking')).slice(0, 255),
    }));
  return {
    name: CHECK_NAME,
    head_sha: headSha,
    status: 'completed',
    conclusion: blocking.length ? 'failure' : 'success',
    output: {
      title: blocking.length ? `${blocking.length} blocking finding(s)` : 'No blocking findings',
      summary: sanitizeNoWake(`Review by ${reviewer.backend}${reviewer.model ? ` · ${reviewer.model}` : ''} (round ${round}/${max}); ${findings.length} finding(s).`),
      annotations,
    },
  };
}

function buildReviewBody({ findings = [], reviewer, round, max }) {
  const head = `Review by ${reviewer.backend}${reviewer.model ? ` · ${reviewer.model}` : ''} · round ${round}/${max}`;
  const lines = findings.map((f) => `- ${f.blocking ? '**blocking**' : 'non-blocking'}${f.path ? ` \`${f.path}${f.line ? `:${f.line}` : ''}\`` : ''}: ${f.message}`);
  const body = [head, '', lines.length ? lines.join('\n') : 'No findings.'].join('\n');
  return sanitizeNoWake(body);
}

function limitComment({ max = DEFAULT_MAX_ROUNDS, owner = 'TheDeepestSpace' } = {}) {
  return sanitizeNoWake(
    `Review depth limit reached (${max} rounds). No further automatic review or auto-fix on this PR. @${owner}, it's back with you; comment \`@${BOT} review\` for one more manual round (this also resets the counter).`
  );
}

module.exports = {
  DEFAULT_MAX_ROUNDS, DEFAULT_REVIEWER_MAP, CHECK_NAME, MAX_ANNOTATIONS,
  keyFor, parseAuthorMarker, pickReviewer, sanitizeNoWake, wouldWake,
  shouldReview, beginRound, shouldAutoFix, checkRunPayload, buildReviewBody, limitComment,
};
