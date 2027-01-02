// Builds the `merge_conflict` repository_dispatch payload shared by the
// nightly crawl (scripts/nightly-crawl.js) and the mergeability watcher
// (scripts/mergeability-watch.js), so both send exactly the shape the worker
// sends and scripts/resolve-agent.js routes (eventFromSystem).
'use strict';

function prRaw(repo, pr, installationId, defaultBranch, source = { nightly_crawl: true }) {
  return {
    repository: {
      full_name: repo,
      name: repo.split('/')[1],
      owner: { login: repo.split('/')[0] },
      default_branch: defaultBranch || pr.base?.ref,
    },
    pull_request: {
      number: pr.number,
      title: pr.title,
      html_url: pr.html_url,
      user: { login: pr.user?.login },
      head: { ref: pr.head?.ref, sha: pr.head?.sha },
      base: { ref: pr.base?.ref },
      mergeable_state: pr.mergeable_state,
    },
    installation: { id: installationId },
    ...source,
  };
}

// `mergeable: false` is GitHub's settled conflict result even while
// `mergeable_state` still reads `unknown`; agentic.yaml merge_conflict
// triggers match only `dirty`, so such a PR is sent as dirty.
function conflictState(pr) {
  return pr.mergeable === false ? 'dirty' : pr.mergeable_state;
}

function mergeConflictRaw(repo, pr, installationId, defaultBranch, source) {
  const state = conflictState(pr);
  const raw = prRaw(repo, { ...pr, mergeable_state: state }, installationId, defaultBranch, source);
  return { ...raw, merge_conflict: { mergeable_state: state, base_ref: pr.base?.ref } };
}

// POSTs the dispatch to `dispatchRepo` (the-intern) with the Actions token.
async function sendMergeConflict({ token, dispatchRepo, raw, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.github.com/repos/${dispatchRepo}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'the-intern-bot',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ event_type: 'merge_conflict', client_payload: { raw } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const err = new Error(`merge_conflict dispatch to ${dispatchRepo} failed (${res.status}): ${await res.text()}`);
    err.status = res.status;
    throw err;
  }
}

module.exports = { prRaw, mergeConflictRaw, sendMergeConflict };
