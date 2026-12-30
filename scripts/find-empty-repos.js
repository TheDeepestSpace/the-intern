// Lists the scheduled agent's candidate projects that have no commits yet
// (GitHub answers "Git Repository is empty" / 409), so the daily pick can skip
// them. Writes `skip=<owner/repo,...>` to $GITHUB_OUTPUT. Best effort: any
// failure here (mint, network) yields an empty skip list and the pick behaves
// as before — it must never be the reason a scheduled run fails.
const fs = require('fs');
const { loadSpecFile } = require('./lib/agentic-yaml');
const { getInstallationToken } = require('./mint-installation-token');

// true = no commits; false = has commits (or can't tell: fail open).
async function isEmptyRepo(repo, token, fetchFn = fetch) {
  const res = await fetchFn(`https://api.github.com/repos/${repo}/commits?per_page=1`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'the-intern-bot' },
  });
  if (res.status === 409) return true;
  if (!res.ok) return false;
  const commits = await res.json();
  return Array.isArray(commits) && commits.length === 0;
}

function candidateRepos(spec, agentName) {
  const def = spec.agents[agentName]?.trigger?.schedule;
  return (def?.projects || []).map((p) => spec.repos[p] || p);
}

async function findEmptyRepos(repos, token, fetchFn = fetch) {
  const empty = [];
  for (const repo of repos) {
    try {
      if (await isEmptyRepo(repo, token, fetchFn)) empty.push(repo);
    } catch (err) {
      console.error(`could not check ${repo}: ${err.message}`);
    }
  }
  return empty;
}

async function main(env = process.env) {
  let empty = [];
  try {
    const repos = candidateRepos(loadSpecFile(env.AGENTIC_FILE || undefined), env.SCHEDULE_AGENT);
    if (repos.length) {
      const token = await getInstallationToken({
        appId: env.APP_ID,
        privateKey: env.APP_PRIVATE_KEY,
        access: repos.map((repo) => ({ repo, scope: 'read' })),
        permissions: { contents: 'read', metadata: 'read' },
      });
      empty = await findEmptyRepos(repos, token);
    }
  } catch (err) {
    console.error(`::warning::find-empty-repos: ${err.message}; not skipping any repo`);
  }
  if (empty.length) console.log(`Skipping empty repos: ${empty.join(', ')}`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `skip=${empty.join(',')}\n`);
  return empty;
}

if (require.main === module) main();

module.exports = { isEmptyRepo, findEmptyRepos, candidateRepos, main };
