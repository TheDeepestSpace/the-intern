#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const { evaluate } = require('./lib/policy-providers');

// Agent-side jurisdiction check (the-intern/docs/policy-providers.md):
//   node policy-check.js <owner/repo> [<pr number>|<branch>]
// Answers from the per-run cache resolve-policies.js wrote (pinned indexes,
// fetched once in the trusted context), so it needs no access to the
// providers' repos. A PR number is resolved to its head branch with `gh`.
//
// Prints JSON { in_jurisdiction, provider, context, applied, policies } and
// exits 0 = in a provider's jurisdiction, 1 = not, 2 = unknown (a covering
// provider's check failed, or bad usage). `applied` = its policies are already
// in this run's prompt; otherwise `policies` carries the provider's policy
// text. Access cannot change mid-run: extra grants apply to the next run.
//
// Env: POLICY_CACHE (default /tmp/policy-cache.json).
const EXIT = { yes: 0, no: 1, unknown: 2 };

function prHeadBranch(repo, pr) {
  const out = execFileSync('gh', ['pr', 'view', String(pr), '--repo', repo, '--json', 'headRefName', '-q', '.headRefName'], { encoding: 'utf8' });
  return out.trim();
}

function check(argv, { cache, headBranch = prHeadBranch } = {}) {
  const [repo, ref] = argv;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { code: EXIT.unknown, out: { error: 'usage: policy-check <owner/repo> [<pr>|<branch>]' } };
  if (!cache) return { code: EXIT.no, out: { in_jurisdiction: false, note: 'no policy providers are configured for this run' } };
  let branch = null;
  let pr = null;
  if (ref && /^\d+$/.test(ref)) {
    pr = Number(ref);
    try {
      branch = headBranch(repo, pr) || null;
    } catch (e) {
      return { code: EXIT.unknown, out: { in_jurisdiction: null, error: `could not read ${repo}#${pr}: ${e.message.split('\n')[0]}` } };
    }
  } else if (ref) branch = ref;

  const { matches, unknown } = evaluate(null, cache.providers || [], { repo, branch });
  if (unknown.length) return { code: EXIT.unknown, out: { in_jurisdiction: null, error: `jurisdiction check failed for provider(s) ${unknown.join(', ')}` } };
  if (matches.length > 1) return { code: EXIT.unknown, out: { in_jurisdiction: null, error: `claimed by more than one provider (${matches.map(m => m.provider).join(', ')})` } };
  if (!matches.length) return { code: EXIT.no, out: { in_jurisdiction: false, repo, branch, pr } };
  const [{ provider, entry }] = matches;
  const ix = cache.providers.find(p => p.provider === provider);
  const applied = cache.applied === provider;
  return {
    code: EXIT.yes,
    out: {
      in_jurisdiction: true, provider, identity: ix.identity, repo, branch, pr, context: entry.context, applied,
      ...(applied ? {} : { policies: (ix.prompts || []).map(p => p.text) }),
      ...(entry.access.length && !applied ? { note: 'extra access for this provider applies only to runs started in its jurisdiction' } : {}),
    },
  };
}

if (require.main === module) {
  let cache = null;
  try {
    const text = fs.readFileSync(process.env.POLICY_CACHE || '/tmp/policy-cache.json', 'utf8');
    cache = text.trim() ? JSON.parse(text) : null;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.log(JSON.stringify({ in_jurisdiction: null, error: `policy cache unreadable: ${e.message}` }));
      process.exit(EXIT.unknown);
    }
  }
  const { code, out } = check(process.argv.slice(2), { cache });
  console.log(JSON.stringify(out, null, 2));
  process.exit(code);
}

module.exports = { check, EXIT };
