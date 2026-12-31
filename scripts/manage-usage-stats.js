// Aggregates per-backend token usage and nominal cost into the-intern-data's
// `main` branch after every dispatch (issue #363): machine-readable state in
// usage-stats.json, plus a regenerated README section between
// <!-- usage:start --> and <!-- usage:end --> (rest of README untouched).
// Best-effort like manage-run-log.js: never fails the dispatch.
//
// Figures are notional API-rate estimates, not amounts billed on subscription
// plans.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveDataRepoRemoteUrl, redactUrl } = require('./data-repo-remote.js');
const { readAgentFileIfExists } = require('./lib/agent-file.js');

const STATS_FILE = 'usage-stats.json';
const README_FILE = 'README.md';
const START = '<!-- usage:start -->';
const END = '<!-- usage:end -->';
const BRANCH = 'main';

// USD per million tokens {input, cachedInput, output}; used only for codex,
// which reports tokens but not cost (so its cost is always an estimate).
// Matched by longest prefix of the model name; DEFAULT_PRICE otherwise.
const CODEX_PRICES = {
  'gpt-5': { input: 1.25, cachedInput: 0.125, output: 10 },
};
const DEFAULT_PRICE = CODEX_PRICES['gpt-5'];

function emptyTotals() {
  return { runs: 0, failures: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, estimated: false };
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// claude `--output-format json` result: total_cost_usd + usage.
function extractClaudeUsage(resultJson) {
  let data;
  try { data = typeof resultJson === 'string' ? JSON.parse(resultJson) : resultJson; } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  const u = data.usage || {};
  if (data.total_cost_usd === undefined && !data.usage) return null;
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheCreationTokens: num(u.cache_creation_input_tokens),
    costUsd: num(data.total_cost_usd),
    estimated: false,
  };
}

function priceFor(model) {
  const m = String(model || '').toLowerCase();
  const key = Object.keys(CODEX_PRICES).filter(k => m.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key ? CODEX_PRICES[key] : DEFAULT_PRICE;
}

// codex `--json` JSONL: sum `turn.completed` usage (also tolerates a
// token_count-style `usage`/`info.total_token_usage` shape).
function extractCodexUsage(jsonl, model) {
  let input = 0, cached = 0, output = 0, seen = false;
  for (const line of String(jsonl || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const u = ev.type === 'turn.completed' ? ev.usage : ev.msg?.info?.total_token_usage;
    if (!u) continue;
    seen = true;
    if (ev.type === 'turn.completed') {
      input += num(u.input_tokens); cached += num(u.cached_input_tokens); output += num(u.output_tokens);
    } else {
      // cumulative: keep the latest
      input = num(u.input_tokens); cached = num(u.cached_input_tokens); output = num(u.output_tokens);
    }
  }
  if (!seen) return null;
  const p = priceFor(model);
  const uncached = Math.max(0, input - cached); // codex input_tokens includes cached
  const costUsd = (uncached * p.input + cached * p.cachedInput + output * p.output) / 1e6;
  return { inputTokens: uncached, outputTokens: output, cacheReadTokens: cached, cacheCreationTokens: 0, costUsd, estimated: true };
}

function addUsage(t, usage, { failed = false } = {}) {
  t.runs += 1;
  if (failed) t.failures += 1;
  if (!usage) return t;
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'costUsd']) t[k] += usage[k];
  if (usage.estimated) t.estimated = true;
  return t;
}

function recordRun(state, { backend, model, date, usage, failed }) {
  const s = state && typeof state === 'object' ? state : {};
  s.backends = s.backends || {};
  s.models = s.models || {};
  s.days = s.days || {};
  const b = backend || 'unknown';
  const mdl = `${b}/${model || 'unknown'}`;
  addUsage(s.backends[b] = { ...emptyTotals(), ...s.backends[b] }, usage, { failed });
  addUsage(s.models[mdl] = { ...emptyTotals(), ...s.models[mdl] }, usage, { failed });
  const day = s.days[date] = s.days[date] || {};
  addUsage(day[b] = { ...emptyTotals(), ...day[b] }, usage, { failed });
  return s;
}

const fmtInt = n => Math.round(n).toLocaleString('en-US');
const fmtUsd = (t) => `${t.estimated ? '~' : ''}$${t.costUsd.toFixed(2)}`;

function renderTable(label, rows) {
  const lines = [`| ${label} | Runs | Failed | Input | Output | Cache read | Cache write | Nominal USD |`, '|---|--:|--:|--:|--:|--:|--:|--:|'];
  for (const [name, t] of rows) {
    lines.push(`| ${name} | ${t.runs} | ${t.failures} | ${fmtInt(t.inputTokens)} | ${fmtInt(t.outputTokens)} | ${fmtInt(t.cacheReadTokens)} | ${fmtInt(t.cacheCreationTokens)} | ${fmtUsd(t)} |`);
  }
  return lines.join('\n');
}

function renderSection(state, { days = 7 } = {}) {
  const sorted = o => Object.entries(o || {}).sort(([a], [b]) => a.localeCompare(b));
  const parts = [
    START,
    '## Usage',
    '',
    '_Notional API-rate estimates, not billed amounts on subscription plans. `~` marks estimates (codex cost is computed from per-model API prices). Generated by `scripts/manage-usage-stats.js`; do not edit between the markers._',
    '',
    renderTable('Backend', sorted(state.backends)),
    '',
    renderTable('Model', sorted(state.models)),
  ];
  const recent = Object.keys(state.days || {}).sort().reverse().slice(0, days);
  if (recent.length) {
    const rows = [];
    for (const d of recent) for (const [b, t] of sorted(state.days[d])) rows.push([`${d} ${b}`, t]);
    parts.push('', `<details><summary>Last ${recent.length} day(s)</summary>`, '', renderTable('Day / backend', rows), '', '</details>');
  }
  parts.push(END);
  return parts.join('\n');
}

function updateReadme(readme, section) {
  const text = readme || '';
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s !== -1 && e > s) return text.slice(0, s) + section + text.slice(e + END.length);
  return (text ? text.replace(/\s*$/, '\n\n') : '# the-intern-data\n\n') + section + '\n';
}

function runGit(args, options = {}) {
  const { allowFailure = false, ...rest } = options;
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...rest }).trim();
  } catch (err) {
    if (allowFailure) return '';
    throw new Error(`git ${redactUrl(args.join(' '))} failed: ${redactUrl((err.stderr || err.message || '').toString().trim())}`);
  }
}

// Applies `mutate(state)` to usage-stats.json on the data repo's main branch
// and regenerates the README section; retries on push races.
async function pushStats(mutate, { remoteUrl, maxAttempts = 4 } = {}) {
  const url = remoteUrl || await resolveDataRepoRemoteUrl();
  if (!url) throw new Error('the-intern-data remote is not configured');
  runGit(['config', '--global', '--add', 'safe.directory', process.cwd()], { allowFailure: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-stats-'));
  const opts = { cwd: dir };
  try {
    runGit(['init', '-q', '-b', BRANCH, dir]);
    runGit(['config', 'user.name', 'the-intern-bot[bot]'], opts);
    runGit(['config', 'user.email', '308992161+the-intern-bot[bot]@users.noreply.github.com'], opts);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      runGit(['fetch', '-q', url, `+${BRANCH}:refs/remotes/origin/${BRANCH}`], { ...opts, allowFailure: true });
      const hasRemote = !!runGit(['rev-parse', '--verify', '-q', `refs/remotes/origin/${BRANCH}`], { ...opts, allowFailure: true });
      if (hasRemote) runGit(['reset', '-q', '--hard', `refs/remotes/origin/${BRANCH}`], opts);
      const statsPath = path.join(dir, STATS_FILE);
      const readmePath = path.join(dir, README_FILE);
      let state = {};
      try { state = JSON.parse(fs.readFileSync(statsPath, 'utf8')); } catch { /* first run or unreadable */ }
      state = mutate(state);
      fs.writeFileSync(statsPath, JSON.stringify(state, null, 2) + '\n');
      let readme = '';
      try { readme = fs.readFileSync(readmePath, 'utf8'); } catch { /* none yet */ }
      fs.writeFileSync(readmePath, updateReadme(readme, renderSection(state)));
      runGit(['add', STATS_FILE, README_FILE], opts);
      runGit(['commit', '-q', '-m', 'usage-stats: record dispatch'], opts);
      try {
        runGit(['push', '-q', url, `HEAD:refs/heads/${BRANCH}`], opts);
        return state;
      } catch (err) {
        if (attempt < maxAttempts && /non-fast-forward|fetch first|rejected/i.test(err.message)) {
          console.warn(`Usage stats push rejected (attempt ${attempt}/${maxAttempts}), retrying.`);
          if (hasRemote) runGit(['reset', '-q', '--hard', `refs/remotes/origin/${BRANCH}`], opts);
          else runGit(['update-ref', '-d', 'HEAD'], opts);
          continue;
        }
        throw err;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Agent-written files read by root; anything but a plain file counts as absent.
function readIf(file) {
  try { return readAgentFileIfExists(file); } catch { return null; }
}

// Best-effort: warns, never throws.
async function saveUsageStats({ env = process.env, now = new Date(), remoteUrl } = {}) {
  try {
    const backend = String(env.USAGE_BACKEND || '').toLowerCase() || 'unknown';
    const model = env.USAGE_MODEL || '';
    const failed = !!env.USAGE_STATUS && env.USAGE_STATUS !== 'success';
    let usage = null;
    if (backend === 'codex') {
      const log = readIf(env.CODEX_EVENTS_FILE || '/tmp/codex-events.jsonl');
      usage = log && extractCodexUsage(log, model);
    } else {
      const res = readIf(env.RESULT_FILE || '/tmp/result.json');
      usage = res && extractClaudeUsage(res);
    }
    const date = now.toISOString().slice(0, 10);
    await pushStats(s => recordRun(s, { backend, model, date, usage, failed }), { remoteUrl });
    console.log(`Recorded usage stats for ${backend}.`);
  } catch (err) {
    console.warn(`::warning::Failed to record usage stats: ${redactUrl(String(err && err.message || err))}`);
  }
}

if (require.main === module) {
  saveUsageStats().finally(() => { process.exitCode = 0; });
}

module.exports = {
  extractClaudeUsage, extractCodexUsage, recordRun, renderSection, updateReadme, pushStats, saveUsageStats,
  START, END, STATS_FILE,
};
