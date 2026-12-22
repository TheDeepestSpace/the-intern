// Pure logic for the auto-reviewer of the-intern PRs (issue #383): reviewer
// selection, the per-PR round counter + depth limit, mention sanitising (only
// the harness may add the one mention that wakes the author), the check-run
// payload, the one-review-with-inline-threads payload and the limit comment.
// No I/O here; manage-review-rounds.js persists the counter on a the-intern-data
// branch, prepare-review.js / post-review.js / trigger-pr-review.js do the I/O.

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

// Reviewer (backend + model) for a PR whose author session used `authorBackend`,
// from the `review.reviewers` config ({author_backend: {backend, model}}).
function pickReviewerConfig(authorBackend, reviewers = {}) {
  const a = String(authorBackend ?? '').toLowerCase();
  const entry = reviewers[a] || reviewers.default || {};
  return {
    backend: entry.backend || pickReviewer(a),
    model: entry.model || 'default',
  };
}

// `review:` block of agentic.yaml with defaults filled in.
function reviewConfig(spec = {}) {
  const r = spec.review || {};
  return {
    max_rounds: Number(r.max_rounds) > 0 ? Number(r.max_rounds) : DEFAULT_MAX_ROUNDS,
    repos: (r.repos || []).map((x) => String(spec.repos?.[x] || x).toLowerCase()),
    skip_head_branches: r.skip_head_branches || [],
    reviewers: r.reviewers || {},
  };
}

const globToRe = (g) => new RegExp(`^${String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

// Does the auto-reviewer cover this PR at all? (bot-authored, configured repo,
// head branch not excluded.) Anything else gets a "skipped" check.
function coverage({ cfg, repo, pr, botLogin }) {
  const author = String(pr.user?.login ?? '').toLowerCase();
  const bot = String(botLogin).toLowerCase();
  if (author !== `${bot}[bot]` && author !== bot) return { covered: false, reason: 'not a bot-authored PR' };
  if (cfg.repos.length && !cfg.repos.includes(String(repo).toLowerCase())) return { covered: false, reason: 'repository is not covered by the auto-reviewer' };
  const ref = pr.head?.ref || '';
  if (cfg.skip_head_branches.some((g) => globToRe(g).test(ref))) return { covered: false, reason: `head branch \`${ref}\` has its own review process` };
  return { covered: true };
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

// What the reviewer agent may write (/tmp/review-findings.json) is untrusted
// model output: coerce it to a bounded, well-formed list. Severity is
// 'blocking' | 'non-blocking'; anything else counts as non-blocking.
const MAX_FINDINGS = 50;
function normalizeFindings(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.findings) ? raw.findings : [];
  const str = (v, n) => String(v ?? '').trim().slice(0, n);
  const lineNo = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  const findings = [];
  for (const f of list.slice(0, MAX_FINDINGS)) {
    if (!f || typeof f !== 'object') continue;
    const message = str(f.message ?? f.body, 4000);
    if (!message) continue;
    const path = str(f.path ?? f.file, 500).replace(/^\/+/, '') || undefined;
    const line = path ? lineNo(f.line ?? f.start_line) : undefined;
    const end = line ? lineNo(f.end_line ?? f.endLine) : undefined;
    findings.push({
      blocking: String(f.severity ?? (f.blocking ? 'blocking' : '')).toLowerCase() === 'blocking',
      path, line, endLine: end && end >= line ? end : undefined,
      title: str(f.title, 120) || undefined,
      message,
    });
  }
  return { summary: str(raw?.summary, 4000), findings };
}

// Right-side line numbers present in a unified-diff patch (the only lines a
// review comment can anchor to; anything else makes GitHub reject the review).
function patchLines(patch) {
  const lines = new Set();
  let n = 0;
  for (const l of String(patch ?? '').split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { n = Number(h[1]); continue; }
    if (!n) continue;
    if (l.startsWith('-') || l.startsWith('\\')) continue;
    lines.add(n++);
  }
  return lines;
}

const label = (f) => (f.blocking ? '**blocking**' : 'non-blocking');
const who = (reviewer) => `${reviewer.backend}${reviewer.model && reviewer.model !== 'default' ? ` · ${reviewer.model}` : ''}`;

// The wake-up line. Only this function may emit the bot mention; everything
// model-written goes through sanitizeNoWake first.
function wakeLine() {
  return `@${BOT} please address the blocking findings above and push a fix.`;
}

// One GitHub review: summary body + an inline thread per finding that sits on
// a line of the diff (`diffLines`: {path -> Set<line>}; omitted = no filter).
// event is always COMMENT (the bot authors the PR, so it cannot request
// changes on it). The mention is added here, by the harness, only when there
// are blocking findings and the round is under the limit (shouldAutoFix).
function buildReview({ summary = '', findings = [], reviewer, round, max = DEFAULT_MAX_ROUNDS, diffLines } = {}) {
  const blocking = findings.filter((f) => f.blocking);
  const onDiff = (f) => f.path && f.line && (!diffLines || (diffLines[f.path] && diffLines[f.path].has(f.endLine || f.line)));
  const inline = findings.filter(onDiff);
  const comments = inline.map((f) => {
    const c = {
      path: f.path,
      line: f.endLine || f.line,
      side: 'RIGHT',
      body: sanitizeNoWake(`${label(f)}${f.title ? ` — ${f.title}` : ''}\n\n${f.message}`),
    };
    if (f.endLine && f.endLine !== f.line) c.start_line = f.line;
    return c;
  });
  const rest = findings.filter((f) => !inline.includes(f));
  const head = `Review by ${who(reviewer)} · round ${round}/${max} · ${blocking.length} blocking, ${findings.length - blocking.length} non-blocking`;
  const parts = [head];
  if (summary) parts.push(sanitizeNoWake(summary));
  if (rest.length) {
    parts.push(rest.map((f) => `- ${label(f)}${f.path ? ` \`${f.path}${f.line ? `:${f.line}` : ''}\`` : ''}: ${sanitizeNoWake(f.message)}`).join('\n'));
  }
  if (!findings.length) parts.push('No findings.');
  const wake = shouldAutoFix(findings, { round, max });
  if (wake) parts.push(wakeLine());
  else if (blocking.length) parts.push(`Review depth limit reached (${max} rounds): no automatic fix will be requested; this needs a human.`);
  return { event: 'COMMENT', body: parts.join('\n\n'), comments, wake };
}

// Neutral/success result for a PR the reviewer does not (or can no longer)
// review, so a required `the-intern review` check never hangs.
function skippedCheckPayload({ headSha, reason, conclusion = 'neutral' }) {
  return {
    name: CHECK_NAME,
    head_sha: headSha,
    status: 'completed',
    conclusion,
    output: { title: 'Review skipped', summary: sanitizeNoWake(`Skipped: ${reason}.`) },
  };
}

function limitComment({ max = DEFAULT_MAX_ROUNDS, owner = 'TheDeepestSpace' } = {}) {
  return sanitizeNoWake(
    `Review depth limit reached (${max} rounds). No further automatic review or auto-fix on this PR. @${owner}, it's back with you; comment \`@${BOT} review\` for one more manual round (this also resets the counter).`
  );
}

module.exports = {
  DEFAULT_MAX_ROUNDS, DEFAULT_REVIEWER_MAP, CHECK_NAME, MAX_ANNOTATIONS, BOT,
  keyFor, parseAuthorMarker, pickReviewer, pickReviewerConfig, reviewConfig, coverage,
  sanitizeNoWake, wouldWake, shouldReview, beginRound, shouldAutoFix,
  normalizeFindings, patchLines, buildReview, checkRunPayload, skippedCheckPayload, limitComment,
};
