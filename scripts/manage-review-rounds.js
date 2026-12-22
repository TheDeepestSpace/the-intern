// CLI/IO for the per-PR review-round counter, stored on the `review-rounds`
// branch of the-intern-data (same store mechanics as pending retries).
//   REPO=o/r PR=12 HEAD_SHA=abc [MANUAL=1] [MAX_ROUNDS=3] node scripts/manage-review-rounds.js
// Prints one JSON line {action: review|limit|duplicate, round, announce?}.
const { updateEntries } = require('./manage-pending-retries.js');
const { beginRound, DEFAULT_MAX_ROUNDS } = require('./lib/pr-review.js');

const STORE = { branch: 'review-rounds', file: 'review-rounds.json' };

async function main(env = process.env, update = updateEntries) {
  const max = Number(env.MAX_ROUNDS) > 0 ? Number(env.MAX_ROUNDS) : DEFAULT_MAX_ROUNDS;
  const result = await update(
    (entries) => beginRound(entries, { repo: env.REPO, pr: env.PR, headSha: env.HEAD_SHA, max, manual: env.MANUAL === '1' }),
    STORE
  );
  console.log(JSON.stringify(result));
  return result;
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
module.exports = { main, STORE };
