// Nightly maintenance (issues #161, #413): the-intern-data accumulates two
// branches per dispatched issue/PR — summaries/<repo-slug>/<n> (written by
// manage-summaries.js) and workspace/<repo-slug>/<n> (written by
// manage-workspace-backup.js). Once the target issue or PR is closed (any
// reason: merged, closed-unmerged, or a closed issue) that state has no
// further purpose, so both branches are deleted. Open targets are kept.
// Anything that can't be positively resolved to "closed" (404, API error,
// unmintable token, unmappable slug) is skipped and logged, never deleted.
// Set DRY_RUN=1 (or pass --dry-run) to log what would be deleted.
const { execSync } = require('child_process');
const { resolveDataRepoRemoteUrl, redactUrl } = require('./data-repo-remote.js');
const { getInstallationToken, getPrivateKey } = require('./mint-installation-token.js');

// The org owning every target repo the-intern dispatches into. slugToOwnerRepo
// strips this exact, known string as a literal prefix rather than splitting
// the slug on its first hyphen, so recovery stays unambiguous regardless of
// hyphens in either the org or repo name — don't swap in a hyphen-split
// shortcut, that's what would actually break if TARGET_ORG ever gets one.
const TARGET_ORG = 'TheDeepestSpace';
const BRANCH_KINDS = ['summaries', 'workspace', 'workspace-commits'];
const FETCH_TIMEOUT_MS = 30_000;

function runGit(cmd, options = {}) {
  const { allowFailure = false, ...execOptions } = options;
  try {
    return execSync(`git ${cmd}`, { encoding: 'utf8', ...execOptions }).trim();
  } catch (err) {
    if (allowFailure) return '';
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${redactUrl(cmd)} failed: ${redactUrl(detail)}`);
  }
}

function ensureSafeDirectory(dir = process.cwd()) {
  runGit(`config --global --add safe.directory "${dir}"`, { allowFailure: true });
}

function slugToOwnerRepo(slug, org = TARGET_ORG) {
  const prefix = `${org}-`;
  if (!slug.startsWith(prefix)) return null;
  const repo = slug.slice(prefix.length);
  if (!repo) return null;
  return `${org}/${repo}`;
}

// Parses `git ls-remote --heads` output into per-(repo, issue#) groups,
// picking out only the summaries/ and workspace/ branches those two scripts
// manage, and dropping any slug that can't be mapped back to an owner/repo
// (left untouched rather than guessed at).
function parseCandidates(lsRemoteOutput, org = TARGET_ORG) {
  const candidates = new Map();
  const skippedSlugs = new Set();

  for (const line of lsRemoteOutput.split('\n')) {
    const match = line.match(/refs\/heads\/(summaries|workspace|workspace-commits)\/(.+)\/([^/]+)$/);
    if (!match) continue;
    const [, kind, slug, leaf] = match;
    // manage-workspace-backup.js adds a `-<sha>` (or timestamp) suffix when a
    // recovery ref diverges; it belongs to the same issue/PR.
    const issueNumber = kind === 'workspace-commits' ? leaf.replace(/-[0-9a-f]{12,13}$/, '') : leaf;

    const targetRepo = slugToOwnerRepo(slug, org);
    if (!targetRepo) {
      skippedSlugs.add(slug);
      continue;
    }

    const key = `${targetRepo}#${issueNumber}`;
    const entry = candidates.get(key) || { targetRepo, issueNumber, branches: {} };
    const branchName = `${kind}/${slug}/${leaf}`;
    if (leaf === issueNumber) entry.branches[kind] = branchName;
    else (entry.recoveryBranches ||= []).push(branchName);
    candidates.set(key, entry);
  }

  return { candidates: [...candidates.values()], skippedSlugs: [...skippedSlugs] };
}

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'the-intern-bot-cleanup-data-branches',
  };
}

// Uses the issues endpoint, which resolves both issues and PRs (a merged PR
// is state "closed"). Returns 'open' | 'closed' | 'not-found'; 404 (deleted
// repo/target, other repo) is a normal skip. Any other non-2xx throws so the
// caller never deletes on an API error.
async function getTargetState(targetRepo, issueNumber, token, fetchImpl = fetch) {
  const res = await fetchImpl(`https://api.github.com/repos/${targetRepo}/issues/${issueNumber}`, {
    headers: authHeaders(token),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 404) return 'not-found';
  if (!res.ok) {
    throw new Error(`GitHub API error checking ${targetRepo}#${issueNumber} (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  if (data.state === 'closed') return 'closed';
  if (data.state === 'open') return 'open';
  throw new Error(`Unexpected state ${JSON.stringify(data.state)} for ${targetRepo}#${issueNumber}`);
}

// Returns true if the branch was actually deleted, false if it was already
// gone (e.g. deleted by a concurrent run) — both are success outcomes; only a
// genuine push failure throws.
function deleteBranch(remoteUrl, branchName) {
  try {
    runGit(`push ${remoteUrl} :${branchName}`);
    return true;
  } catch (err) {
    if (/remote ref does not exist/i.test(err.message)) return false;
    throw err;
  }
}

// One installation token per target repo, minted lazily and reused across
// every issue# found for that repo — a repo with several stale branch groups
// shouldn't mint a fresh token per issue. Caches a mint failure too (as
// null) so a repo whose installation is gone (deleted/renamed/uninstalled)
// isn't retried for every candidate that references it.
async function getTokenForRepo(targetRepo, env, cache, mintFn = getInstallationToken) {
  if (cache.has(targetRepo)) return cache.get(targetRepo);
  let token = null;
  try {
    token = await mintFn({
      appId: env.APP_ID,
      privateKey: getPrivateKey(env),
      targetRepo,
      permissions: { issues: 'read', pull_requests: 'read' },
    });
  } catch (err) {
    console.warn(`::warning::Could not mint an installation token for ${targetRepo}, leaving its branches untouched: ${err.message}`);
  }
  cache.set(targetRepo, token);
  return token;
}

async function main(env = process.env, deps = {}, argv = process.argv.slice(2)) {
  const {
    getTargetStateFn = getTargetState,
    deleteBranchFn = deleteBranch,
    getTokenForRepoFn = getTokenForRepo,
  } = deps;
  const dryRun = argv.includes('--dry-run') || /^(1|true)$/i.test(env.DRY_RUN || '');

  let remoteUrl;
  try {
    remoteUrl = await resolveDataRepoRemoteUrl();
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (!remoteUrl) {
    console.error('::error::the-intern-data remote is not configured (DATA_REPO_TOKEN or DATA_REPO_REMOTE_URL); cannot clean up.');
    process.exitCode = 1;
    return;
  }
  if (!env.APP_ID || !getPrivateKey(env)) {
    console.error('::error::APP_ID/APP_PRIVATE_KEY secrets are required to check issue/PR state.');
    process.exitCode = 1;
    return;
  }

  ensureSafeDirectory();

  let lsRemoteOutput;
  try {
    lsRemoteOutput = runGit(`ls-remote --heads ${remoteUrl}`);
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
    return;
  }

  const { candidates, skippedSlugs } = parseCandidates(lsRemoteOutput);
  if (skippedSlugs.length > 0) {
    console.warn(`::warning::Could not recover owner/repo for ${skippedSlugs.length} branch slug(s), left untouched: ${skippedSlugs.join(', ')}`);
  }
  console.log(`Found ${candidates.length} summaries/workspace branch group(s) across ${new Set(candidates.map((c) => c.targetRepo)).size} repo(s).${dryRun ? ' [dry run]' : ''}`);

  const tokenCache = new Map();
  const counts = { closed: 0, open: 0, notFound: 0, skipped: 0, branches: 0 };

  for (const candidate of candidates) {
    const { targetRepo, issueNumber, branches } = candidate;

    const token = await getTokenForRepoFn(targetRepo, env, tokenCache);
    if (!token) {
      counts.skipped++;
      continue;
    }

    let state;
    try {
      state = await getTargetStateFn(targetRepo, issueNumber, token);
    } catch (err) {
      console.warn(`::warning::Could not check state for ${targetRepo}#${issueNumber}, leaving its branches untouched: ${err.message}`);
      counts.skipped++;
      continue;
    }
    if (state === 'not-found') {
      console.log(`${targetRepo}#${issueNumber}: not found (404), leaving its branches untouched`);
      counts.notFound++;
      continue;
    }
    if (state !== 'closed') {
      counts.open++;
      continue;
    }

    counts.closed++;
    const deleted = [];
    const branchNames = [...BRANCH_KINDS.map((kind) => branches[kind]).filter(Boolean), ...(candidate.recoveryBranches || [])];
    for (const branchName of branchNames) {
      if (dryRun) {
        deleted.push(branchName);
        counts.branches++;
        continue;
      }
      try {
        if (await deleteBranchFn(remoteUrl, branchName)) {
          deleted.push(branchName);
          counts.branches++;
        }
      } catch (err) {
        console.error(`::error::Failed to delete ${branchName}: ${redactUrl(err.message)}`);
        process.exitCode = 1;
      }
    }
    if (deleted.length > 0) {
      console.log(`Closed ${targetRepo}#${issueNumber}: ${dryRun ? 'would delete' : 'deleted'} ${deleted.join(', ')}`);
    }
  }

  console.log(
    `Done${dryRun ? ' (dry run)' : ''}. ${dryRun ? 'Would delete' : 'Deleted'} ${counts.branches} branch(es) for ${counts.closed} closed target(s); ` +
      `kept ${counts.open} open, ${counts.notFound} not found, ${counts.skipped} skipped (token/API error).`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error in cleanup-data-branches:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { slugToOwnerRepo, parseCandidates, getTargetState, deleteBranch, getTokenForRepo, main };
