// Stale-PR nudge (issue #367): pure helpers for the nightly crawl. The comment
// is a status note for the human owner. It must never dispatch an agent, so it
// carries no bot mention, no imperative phrasing and no code blocks, and it
// never echoes user-authored text (titles, review bodies) that could.
const STALE_MS = 2 * 24 * 60 * 60 * 1000;
const MAX_NUDGES = 5;
const NUDGE_MARKER = '<!-- stale-pr-nudge -->';
const OWNER = 'TheDeepestSpace';

function isWipDraft(pr) {
  if (!pr.draft) return false;
  const labels = (pr.labels || []).map((l) => String(l.name || l).toLowerCase());
  return /^\s*(\[wip\]|wip\b|draft:)/i.test(pr.title || '') || labels.some((l) => /wip|do not merge|work in progress/.test(l));
}

// Oldest-stale first; clearly-WIP drafts excluded. Uses the PR's updated_at.
function selectStalePrs(pulls, now = Date.now(), staleMs = STALE_MS) {
  return pulls
    .filter((pr) => pr.state !== 'closed' && !isWipDraft(pr))
    .map((pr) => ({ pr, at: Date.parse(pr.updated_at) }))
    .filter(({ at }) => Number.isFinite(at) && now - at >= staleMs)
    .sort((a, b) => a.at - b.at)
    .map(({ pr }) => pr);
}

function hasNudgeAsLatest(comments = []) {
  if (comments.length === 0) return false;
  const last = [...comments].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1);
  return typeof last.body === 'string' && last.body.includes(NUDGE_MARKER);
}

// GraphQL reviewThreads nodes -> unresolved ones, one entry each.
function summarizeThreads(nodes = []) {
  return nodes
    .filter((t) => t && !t.isResolved && !t.isOutdated)
    .map((t) => {
      const c = t.comments?.nodes?.[0] || {};
      return { path: c.path || '', line: c.line ?? c.originalLine ?? null, url: c.url || '' };
    });
}

function sanitize(text) {
  return String(text).replace(/[`@]|the-intern-bot/gi, '');
}

function buildNudgeComment({ number, threads = [], ci = {}, mergeable = true }) {
  const ciState = ci.none ? 'none' : ci.green ? 'green' : ci.failing?.length ? 'failing' : 'pending/unknown';
  const lines = [NUDGE_MARKER, `@${OWNER} status note: PR #${number} has had no activity for 2+ days.`, ''];
  lines.push(`CI: ${ciState}${ci.failing?.length ? ` (${ci.failing.map(sanitize).join(', ')})` : ''}. Mergeable: ${mergeable ? 'yes' : 'no'}.`);
  if (threads.length > 0) {
    lines.push('', `Unresolved review threads (${threads.length}):`);
    for (const t of threads) lines.push(`- ${t.path ? `${sanitize(t.path)}${t.line ? `:${t.line}` : ''} — ` : ''}${t.url}`);
  }
  lines.push('');
  if (threads.length === 0 && ci.green && mergeable) {
    lines.push('All threads resolved — ready to merge?');
  } else {
    const needed = [];
    if (threads.length > 0) needed.push('how to resolve the open review threads');
    if (ci.failing?.length) needed.push('whether to fix or override the failing CI');
    else if (ci.none) needed.push('whether to retrigger CI (none ran on the head commit)');
    else if (!ci.green) needed.push('whether to wait for CI');
    if (!mergeable) needed.push('how to handle the merge conflict');
    lines.push(`Owner decision needed: ${needed.join('; ')}.`);
  }
  return lines.join('\n');
}

const THREADS_QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved isOutdated comments(first:1){nodes{path line originalLine url}}}}}}}';

module.exports = { STALE_MS, MAX_NUDGES, NUDGE_MARKER, OWNER, THREADS_QUERY, isWipDraft, selectStalePrs, hasNudgeAsLatest, summarizeThreads, buildNudgeComment };
