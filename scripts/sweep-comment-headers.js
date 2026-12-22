#!/usr/bin/env node
// Post-run backstop for the gh shim: PATCHes the backend/model header into any
// issue comment / PR review comment the App authored in TARGET_REPO since
// SWEEP_SINCE that still lacks the hidden `<!-- the-intern` marker (curl, MCP
// tools, anything that bypassed the shim). Trigger comments (leading @-mention)
// are left raw. Submitted PR review bodies can't be edited via the API, so
// reviews without a marker are only reported. Best-effort: never fails the job.
//   env: GH_TOKEN, TARGET_REPO, SWEEP_SINCE (ISO), BOT_LOGIN (default
//   the-intern-bot[bot]), THE_INTERN_BACKEND, THE_INTERN_MODEL
'use strict';
const { withHeader } = require('./lib/comment-header.js');
const { isTrigger } = require('./lib/gh-header.js');

const hasMarker = (body) => /<!-- the-intern[:\s>-]/.test(String(body ?? ''));

// api(method, path, body?) -> parsed JSON (arrays pre-flattened across pages).
async function sweep({ api, repo, since, bot, meta, log = console.log }) {
  const sinceMs = Date.parse(since);
  if (!repo || Number.isNaN(sinceMs)) throw new Error('repo and a valid since timestamp are required');
  const needs = (c) => c.user && c.user.login === bot && Date.parse(c.created_at) >= sinceMs
    && !hasMarker(c.body) && !isTrigger(c.body);
  const out = { patched: 0, skippedReviews: 0 };

  for (const [list, patch] of [
    [`/repos/${repo}/issues/comments?since=${encodeURIComponent(since)}&per_page=100`, `/repos/${repo}/issues/comments`],
    [`/repos/${repo}/pulls/comments?since=${encodeURIComponent(since)}&per_page=100`, `/repos/${repo}/pulls/comments`],
  ]) {
    for (const c of await api('GET', list)) {
      if (!needs(c)) continue;
      await api('PATCH', `${patch}/${c.id}`, { body: withHeader(c.body, meta) });
      out.patched++;
    }
  }

  const prs = await api('GET', `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`);
  for (const pr of prs) {
    if (Date.parse(pr.updated_at) < sinceMs) break;
    for (const r of await api('GET', `/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`)) {
      if (!r.body || !r.user || r.user.login !== bot || Date.parse(r.submitted_at) < sinceMs || hasMarker(r.body) || isTrigger(r.body)) continue;
      out.skippedReviews++;
      log(`::warning::PR #${pr.number} review ${r.id} has no header (submitted reviews can't be edited)`);
    }
  }
  log(`header sweep: patched ${out.patched} comment(s), ${out.skippedReviews} unpatchable review(s)`);
  return out;
}

async function main(env = process.env) {
  const token = env.GH_TOKEN;
  const api = async (method, path, body) => {
    const all = [];
    let url = `https://api.github.com${path}`;
    for (let page = 0; url && page < 20; page++) {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'the-intern', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${res.status}`);
      const data = await res.json();
      if (method !== 'GET' || !Array.isArray(data)) return data;
      all.push(...data);
      const m = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
      url = m ? m[1] : null;
    }
    return all;
  };
  const model = String(env.THE_INTERN_MODEL || '').trim();
  try {
    await sweep({
      api, repo: env.TARGET_REPO, since: env.SWEEP_SINCE, bot: env.BOT_LOGIN || 'the-intern-bot[bot]',
      meta: { backend: env.THE_INTERN_BACKEND, model: model === 'default' ? '' : model },
    });
  } catch (e) {
    console.log(`::warning::header sweep failed: ${e.message}`);
  }
}

if (require.main === module) main();
module.exports = { sweep, hasMarker };
