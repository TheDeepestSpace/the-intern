// Pure helpers for policy providers (agentic.yaml `policy_providers`, see
// the-intern/docs/policy-providers.md): which providers may claim a repo,
// parsing/validating a provider's jurisdiction index, matching a repo/branch
// against it, and bounding the access an entry asks for by the provider's
// declared ceiling. No network, no YAML dependency (callers parse the file
// text first), so scripts/policy-check.js can use it inside the agent
// container. Provider names never appear in code: everything comes from the
// spec and the provider's own index.
const { repoPatternMatches, globToRegExp, SCOPES } = require('./agentic');

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const ENTRY_KEYS = ['repo', 'branches', 'context', 'access'];
const INDEX_KEYS = ['version', 'entries'];
const MAX_CONTEXT = 8000;
const MAX_ENTRY_ACCESS = 10;
const lc = s => String(s || '').toLowerCase();
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// [[name, provider]] for every provider whose `targets` cover `repo`.
function providersFor(spec, repo) {
  if (!repo) return [];
  return Object.entries(spec.policy_providers || {})
    .filter(([, p]) => (p.targets || []).some(t => repoPatternMatches(spec, t, repo)));
}

// Validates an already-parsed jurisdiction index. Throws on anything
// malformed: a broken index is a failed check, never a partial one.
//   version: 1
//   entries:
//     - repo: owner/repo              # required, concrete
//       branches: ['specage/*']       # optional; omitted = the whole repo
//       context: { ... }              # optional opaque map, handed to the agent and callbacks
//       access: [{ repo, scope }]     # optional, bounded by policies.access
function validateIndex(doc) {
  if (!isObj(doc)) throw new Error('jurisdiction index must be a map');
  for (const k of Object.keys(doc)) if (!INDEX_KEYS.includes(k)) throw new Error(`jurisdiction index: unknown key '${k}'`);
  if (doc.version !== 1) throw new Error('jurisdiction index: version must be 1');
  if (!Array.isArray(doc.entries)) throw new Error('jurisdiction index: entries must be a list');
  return doc.entries.map((e, i) => {
    const w = `jurisdiction index entries[${i}]`;
    if (!isObj(e)) throw new Error(`${w}: must be a map`);
    for (const k of Object.keys(e)) if (!ENTRY_KEYS.includes(k)) throw new Error(`${w}: unknown key '${k}'`);
    if (typeof e.repo !== 'string' || !REPO_RE.test(e.repo)) throw new Error(`${w}.repo: owner/repo required`);
    if (e.branches !== undefined && !(Array.isArray(e.branches) && e.branches.length && e.branches.every(b => typeof b === 'string' && b))) {
      throw new Error(`${w}.branches: non-empty list of globs required`);
    }
    if (e.context !== undefined && !isObj(e.context)) throw new Error(`${w}.context: must be a map`);
    if (JSON.stringify(e.context || {}).length > MAX_CONTEXT) throw new Error(`${w}.context: larger than ${MAX_CONTEXT} characters`);
    const access = e.access === undefined ? [] : e.access;
    if (!Array.isArray(access) || access.length > MAX_ENTRY_ACCESS) throw new Error(`${w}.access: list of at most ${MAX_ENTRY_ACCESS} required`);
    for (const a of access) {
      if (!isObj(a) || typeof a.repo !== 'string' || !REPO_RE.test(a.repo) || !SCOPES.includes(a.scope)) throw new Error(`${w}.access: malformed entry ${JSON.stringify(a)}`);
    }
    return {
      repo: e.repo,
      branches: e.branches || null,
      context: e.context || {},
      access: access.map(a => ({ repo: a.repo, scope: a.scope })),
    };
  });
}

// First entry covering repo (+ branch). An entry with `branches` only covers
// PRs/branches whose name matches; without, the whole repo (issues included).
function matchEntry(entries, { repo, branch }) {
  return entries.find(e => lc(e.repo) === lc(repo)
    && (!e.branches || (!!branch && e.branches.some(g => globToRegExp(g).test(branch))))) || null;
}

// The entry's access requests that the provider's `policies.access` ceiling
// covers (alias | owner/repo | owner/*, scope at least as wide). Anything
// else is refused, never widened. Returns { granted, refused }.
function boundAccess(spec, provider, requested) {
  const ceiling = (provider.policies || {}).access || [];
  const granted = [];
  const refused = [];
  for (const a of requested || []) {
    const ok = ceiling.some(g => repoPatternMatches(spec, g.repo, a.repo) && (a.scope === 'read' || g.scope === 'read/write'));
    (ok ? granted : refused).push({ repo: a.repo, scope: a.scope });
  }
  return { granted, refused };
}

// Adds grants to an access list (a repo listed twice keeps the wider scope).
// Returns a new list; never removes or narrows existing entries.
function mergeAccess(access, extra) {
  const out = access.map(a => ({ ...a }));
  for (const w of extra) {
    if (out.some(a => a.repo === '*')) break;
    const have = out.find(a => lc(a.repo) === lc(w.repo));
    if (!have) out.push({ repo: w.repo, scope: w.scope });
    else if (w.scope === 'read/write') have.scope = 'read/write';
  }
  return out;
}

// Evaluates a target against the cached indexes ({ provider, targets, entries,
// error }). Returns { matches: [{ provider, entry }], unknown: [provider...] }:
// `unknown` lists providers whose targets cover the repo but whose check failed.
function evaluate(spec, indexes, target) {
  const matches = [];
  const unknown = [];
  for (const ix of indexes) {
    const covered = spec
      ? (spec.policy_providers?.[ix.provider]?.targets || []).some(t => repoPatternMatches(spec, t, target.repo))
      : (ix.targets || []).some(t => targetMatches(t, target.repo));
    if (!covered) continue;
    if (ix.error) { unknown.push(ix.provider); continue; }
    const entry = matchEntry(ix.entries || [], target);
    if (entry) matches.push({ provider: ix.provider, entry });
  }
  return { matches, unknown };
}

// Concrete owner/repo or owner/* (aliases already expanded, as cached for the agent).
function targetMatches(pattern, repo) {
  if (pattern.endsWith('/*')) return lc(repo).startsWith(lc(pattern.slice(0, -1)));
  return lc(pattern) === lc(repo);
}

module.exports = { providersFor, validateIndex, matchEntry, boundAccess, mergeAccess, evaluate, globToRegExp, targetMatches };
