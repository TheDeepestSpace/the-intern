// CLI/IO for the per-PR review-round counter, stored on the `review-rounds`
// branch of the-intern-data (same store mechanics as pending retries).
//   REPO=o/r PR=12 HEAD_SHA=abc [MANUAL=1] [MAX_ROUNDS=3] node scripts/manage-review-rounds.js
// Prints one JSON line {action: review|limit|duplicate, round, announce?}.
const { updateEntries } = require('./manage-pending-retries.js');
const { beginRound, DEFAULT_MAX_ROUNDS } = require('./lib/pr-review.js');

const STORE = { branch: 'review-rounds', file: 'review-rounds.json' };

// Claims the next round for a PR (one git commit on the review-rounds branch).
async function claim({ repo, pr, headSha, max, manual = false }, update = updateEntries) {
  return update((entries) => beginRound(entries, { repo, pr, headSha, max, manual }), STORE);
}

async function main(env = process.env, update = updateEntries) {
  const max = Number(env.MAX_ROUNDS) > 0 ? Number(env.MAX_ROUNDS) : DEFAULT_MAX_ROUNDS;
  const result = await claim({ repo: env.REPO, pr: env.PR, headSha: env.HEAD_SHA, max, manual: env.MANUAL === '1' }, update);
  console.log(JSON.stringify(result));
  return result;
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
module.exports = { main, claim, STORE };
