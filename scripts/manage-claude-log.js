// Persists Claude Code session transcripts (issue #395) to the `claude-logs`
// branch of the-intern-data (private) after every agent run, so token usage
// (repeated exploration, retries, subagents, compaction) can be analysed
// later. Mirrors codex-logs (manage-codex-log.js) but is size-trimmed,
// redacted and gzipped, and has date-based retention like action-logs.
//
// Layout on the `claude-logs` branch:
//   <YYYY-MM-DD>/<target-slug>/<issue|no-issue>/<run_id>-<attempt>/<session>.jsonl.gz
//   <YYYY-MM-DD>/<target-slug>/<issue|no-issue>/<run_id>-<attempt>/<session>/subagents/<agent>.jsonl.gz
// i.e. every `*.jsonl` under ~/.claude/projects/<project>/ keeps its path
// relative to the project dir. `--prune` (daily cron) deletes day directories
// older than RETENTION_DAYS and squashes the branch.
//
// Trimming keeps every line/tool call/tool_use input and per-turn
// `message.usage`, `model`, subagent spawns; only oversized strings (mainly
// tool_result bodies and `toolUseResult`) are cut. Redaction reuses
// manage-run-log.js's redactSecrets. Best-effort: never throws, never fails
// the job; errors only warn (redacted).
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { resolveDataRepoRemoteUrl } = require('./data-repo-remote.js');
const { readAgentFile } = require('./lib/agent-file.js');

// Transcripts are agent-written; refuse to load an absurdly large one as root.
const MAX_TRANSCRIPT_READ_BYTES = 256 * 1024 * 1024;

const BRANCH_NAME = 'claude-logs';
const RETENTION_DAYS = 14;
// Per-string caps (bytes ≈ chars). tool_result bodies are the bulk of a
// transcript and rarely needed for token analysis.
const MAX_TOOL_RESULT_CHARS = 4 * 1024;
const MAX_TOOL_INPUT_CHARS = 16 * 1024;
const MAX_OTHER_CHARS = 64 * 1024;
// Cap on one trimmed (pre-gzip) file; the head is kept, a marker line follows.
const MAX_FILE_BYTES = 20 * 1024 * 1024;

function manageRunLog() {
  // Lazy: manage-run-log.js lazily requires this module from its CLI entry.
  return require('./manage-run-log.js');
}

function sanitizeSlug(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '-');
}

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

// <YYYY-MM-DD>/<target-slug>/<issue>/<run_id>-<attempt>
function getRunDir({ date = new Date(), target, issue, runId, attempt = '1' } = {}) {
  return [
    formatDate(date),
    sanitizeSlug(target || 'unknown'),
    issue ? sanitizeSlug(issue) : 'no-issue',
    `${sanitizeSlug(runId)}-${sanitizeSlug(attempt)}`,
  ].join('/');
}

function truncateString(str, max) {
  if (str.length <= max) return str;
  return `${str.slice(0, max)}…[truncated ${str.length - max} chars]`;
}

function truncateDeep(value, max) {
  if (typeof value === 'string') return truncateString(value, max);
  if (Array.isArray(value)) return value.map(v => truncateDeep(v, max));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateDeep(v, max);
    return out;
  }
  return value;
}

// Trims one parsed transcript entry in place-safe fashion (returns a copy).
function trimEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = { ...entry };
  // Duplicate of the tool_result block, often with full file/command output.
  if ('toolUseResult' in out) out.toolUseResult = truncateDeep(out.toolUseResult, MAX_TOOL_RESULT_CHARS);
  const content = out.message && out.message.content;
  if (Array.isArray(content)) {
    const blocks = content.map((block) => {
      if (!block || typeof block !== 'object') return block;
      if (block.type === 'tool_result') return truncateDeep(block, MAX_TOOL_RESULT_CHARS);
      if (block.type === 'tool_use') return { ...block, input: truncateDeep(block.input, MAX_TOOL_INPUT_CHARS) };
      return truncateDeep(block, MAX_OTHER_CHARS);
    });
    out.message = { ...out.message, content: blocks };
  } else if (typeof content === 'string') {
    out.message = { ...out.message, content: truncateString(content, MAX_OTHER_CHARS) };
  }
  return out;
}

// Redacts, trims and re-redacts a whole transcript. Redacting both before
// and after trimming guarantees neither a secret straddling a cut nor one
// introduced by re-serialisation survives. Unparseable lines are redacted and
// truncated as raw text.
function trimTranscript(text, env = process.env, maxBytes = MAX_FILE_BYTES) {
  const { redactSecrets } = manageRunLog();
  const lines = [];
  let bytes = 0;
  let dropped = 0;
  for (const raw of String(text).split('\n')) {
    if (!raw.trim()) continue;
    let line;
    try {
      line = JSON.stringify(trimEntry(JSON.parse(redactSecrets(raw, env))));
    } catch {
      line = truncateString(redactSecrets(raw, env), MAX_OTHER_CHARS);
    }
    line = redactSecrets(line, env);
    if (bytes + line.length + 1 > maxBytes) { dropped++; continue; }
    bytes += line.length + 1;
    lines.push(line);
  }
  if (dropped > 0) lines.push(JSON.stringify({ type: 'trimmed-marker', droppedLines: dropped }));
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// Every *.jsonl under ~/.claude/projects/<project>/..., as {rel, path}.
function collectTranscripts({ homeDir = `/home/${process.env.AGENT_USER || 'dev'}` } = {}) {
  const projectsDir = path.join(homeDir, '.claude', 'projects');
  const files = [];
  let projects;
  try {
    projects = fs.readdirSync(projectsDir, { withFileTypes: true }).filter(e => e.isDirectory());
  } catch {
    return files; // no Claude session dir (codex backend / nothing ran)
  }
  for (const project of projects) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          files.push({ rel: path.relative(path.join(projectsDir, project.name), full), path: full });
        }
      }
    };
    try { walk(path.join(projectsDir, project.name)); } catch { /* skip unreadable project */ }
  }
  return files;
}

async function saveClaudeLog({ info = {}, env = process.env, now = new Date(), homeDir = `/home/${process.env.AGENT_USER || 'dev'}` } = {}) {
  const { redactSecrets, runGit, ensureSafeDirectory, resolveRemoteUrl } = manageRunLog();
  const warn = (msg) => console.warn(`::warning::${redactSecrets(msg, env)}`);
  try {
    if (!info.runId) {
      console.log('Skipping Claude log upload: missing runId.');
      return;
    }
    const files = collectTranscripts({ homeDir });
    if (files.length === 0) {
      console.log('No Claude session transcripts found; nothing to save.');
      return;
    }

    const prepared = [];
    for (const file of files) {
      try {
        const trimmed = trimTranscript(readAgentFile(file.path, { maxBytes: MAX_TRANSCRIPT_READ_BYTES }), env);
        if (trimmed) prepared.push({ rel: `${file.rel}.gz`, data: zlib.gzipSync(Buffer.from(trimmed, 'utf8')) });
      } catch (err) {
        warn(`Could not read Claude transcript ${file.path}: ${err.message}`);
      }
    }
    if (prepared.length === 0) {
      console.log('Claude transcripts are empty; nothing to save.');
      return;
    }

    let remoteUrl;
    try {
      remoteUrl = await resolveRemoteUrl();
    } catch (err) {
      warn(`Skipping Claude log upload: ${err.message}`);
      return;
    }

    const runDir = getRunDir({ date: now, target: info.target, issue: info.issue, runId: info.runId, attempt: info.attempt });
    await withWorktree(async (worktreeDir, gitOpts) => {
      pushWithRetry(remoteUrl, gitOpts, () => {
        try {
          runGit(['checkout', '--orphan', BRANCH_NAME], gitOpts);
          runGit(['rm', '-rf', '--ignore-unmatch', '.'], gitOpts);
        } catch {
          runGit(['checkout', BRANCH_NAME], gitOpts);
        }
        for (const f of prepared) {
          const dest = path.join(worktreeDir, runDir, f.rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, f.data);
        }
        runGit(['add', '--', runDir], gitOpts);
        runGit(['commit', '-m', `claude-log: run ${info.runId}`], gitOpts);
      });
    });
    console.log(`Pushed ${prepared.length} Claude transcript(s) to the-intern-data:${BRANCH_NAME}/${runDir}`);
  } catch (err) {
    warn(`Failed to push Claude transcripts: ${err.message}`);
  }
}

function pushWithRetry(remoteUrl, gitOpts, prepare, { maxAttempts = 3 } = {}) {
  const { runGit } = manageRunLog();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    runGit(['checkout', '--detach'], { ...gitOpts, allowFailure: true });
    runGit(['branch', '-D', BRANCH_NAME], { ...gitOpts, allowFailure: true });
    runGit(['fetch', remoteUrl, `${BRANCH_NAME}:${BRANCH_NAME}`], { ...gitOpts, allowFailure: true });
    prepare();
    try {
      runGit(['push', remoteUrl, BRANCH_NAME], gitOpts);
      return;
    } catch (err) {
      if (/non-fast-forward|fetch first/i.test(err.message) && attempt < maxAttempts) {
        console.warn(`Push to ${BRANCH_NAME} was rejected (attempt ${attempt}/${maxAttempts}), retrying.`);
        continue;
      }
      throw err;
    }
  }
}

async function withWorktree(fn) {
  const { runGit, ensureSafeDirectory } = manageRunLog();
  ensureSafeDirectory();
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-log-'));
  const gitOpts = { cwd: worktreeDir };
  try {
    runGit(['worktree', 'add', '--detach', worktreeDir]);
    ensureSafeDirectory(worktreeDir);
    runGit(['config', 'user.name', 'the-intern-bot[bot]'], { ...gitOpts, allowFailure: true });
    runGit(['config', 'user.email', '308992161+the-intern-bot[bot]@users.noreply.github.com'], { ...gitOpts, allowFailure: true });
    return await fn(worktreeDir, gitOpts);
  } finally {
    runGit(['branch', '-D', BRANCH_NAME], { ...gitOpts, allowFailure: true });
    runGit(['worktree', 'remove', '--force', worktreeDir], { allowFailure: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    runGit(['branch', '-D', `${BRANCH_NAME}-squashed`], { allowFailure: true });
  }
}

// Drops day directories older than RETENTION_DAYS and squashes the branch
// into one orphan commit (lease-guarded force push), same as action-logs.
async function pruneClaudeLogs({ now = new Date(), days = RETENTION_DAYS, maxAttempts = 3 } = {}) {
  const { redactSecrets, runGit, resolveRemoteUrl, isExpiredDir } = manageRunLog();
  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    console.warn(`::warning::Skipping Claude log prune: ${err.message}`);
    return { deleted: [] };
  }
  try {
    return await withWorktree((worktreeDir, gitOpts) => {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        runGit(['branch', '-D', BRANCH_NAME], { ...gitOpts, allowFailure: true });
        runGit(['fetch', remoteUrl, `${BRANCH_NAME}:${BRANCH_NAME}`], { ...gitOpts, allowFailure: true });
        const oldSha = runGit(['rev-parse', '--verify', '-q', BRANCH_NAME], { ...gitOpts, allowFailure: true });
        if (!oldSha) {
          console.log(`No ${BRANCH_NAME} branch; nothing to prune.`);
          return { deleted: [] };
        }
        runGit(['checkout', BRANCH_NAME], gitOpts);
        const expired = fs.readdirSync(worktreeDir).filter(d => isExpiredDir(d, now, days));
        if (expired.length === 0) {
          console.log('No expired claude-log directories.');
          return { deleted: [] };
        }
        for (const d of expired) runGit(['rm', '-rq', '--', d], gitOpts);
        runGit(['checkout', '--orphan', `${BRANCH_NAME}-squashed`], gitOpts);
        runGit(['commit', '--allow-empty', '-m', `claude-logs: prune logs older than ${days} days`], gitOpts);
        try {
          runGit(['push', `--force-with-lease=refs/heads/${BRANCH_NAME}:${oldSha}`, remoteUrl, `HEAD:refs/heads/${BRANCH_NAME}`], gitOpts);
          console.log(`Pruned ${expired.length} claude-log day director${expired.length === 1 ? 'y' : 'ies'}: ${expired.join(', ')}`);
          return { deleted: expired };
        } catch (err) {
          if (attempt < maxAttempts) {
            runGit(['checkout', '--detach'], { ...gitOpts, allowFailure: true });
            runGit(['branch', '-D', `${BRANCH_NAME}-squashed`], { ...gitOpts, allowFailure: true });
            continue;
          }
          throw err;
        }
      }
    });
  } catch (err) {
    console.warn(`::warning::Failed to prune Claude logs: ${redactSecrets(err.message)}`);
    return { deleted: [] };
  }
}

if (require.main === module) {
  (async () => {
    try {
      if (process.argv.includes('--prune')) await pruneClaudeLogs();
      else await saveClaudeLog({ info: manageRunLog().infoFromEnv() });
    } catch (err) {
      console.warn(`::warning::Unexpected error handling Claude logs: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exitCode = 0;
  })();
}

module.exports = {
  BRANCH_NAME, RETENTION_DAYS, getRunDir, trimEntry, trimTranscript, collectTranscripts, saveClaudeLog, pruneClaudeLogs,
};
