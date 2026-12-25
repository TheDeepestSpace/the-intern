// Persists the silenced, accumulated stdout/stderr log of a workflow run to
// the-intern-data (private) at the end of every run (issue #224, extended by
// #335). Every `run:` step in those jobs redirects its output into a single
// on-disk log file instead of streaming it to the public Actions log; the
// final `if: always()` step calls this module so a post-mortem is possible
// after success, failure or cancellation alike. Nothing here ever echoes the
// log to the public run log, uploads an artifact, or writes a step summary.
//
// Layout on the `action-logs` branch:
//   action-logs/<YYYY-MM-DD>/<run_id>-<attempt>-<target-slug>-<issue>.log
// Content is redacted (known token patterns + values of secret-looking env
// vars) and prefixed with a small header. `--prune` mode (daily cron) deletes
// day directories older than RETENTION_DAYS and squashes the branch to a
// single orphan commit so deleted logs don't live on in history.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveDataRepoRemoteUrl, redactUrl } = require('./data-repo-remote.js');

const BRANCH_NAME = 'action-logs';
const LOG_DIR = 'action-logs';
const RETENTION_DAYS = 7;
// Caps what gets pushed, not what the job wrote to disk: keeps a single
// pathological run from ballooning the-intern-data. The tail is what matters
// for debugging a failure anyway (mirrors manage-codex-log.js's
// MAX_LOG_BYTES/manage-workspace-backup.js's TRANSCRIPT_TAIL_BYTES reasoning).
const MAX_LOG_BYTES = 5 * 1024 * 1024;

function sanitizeSlug(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '-');
}

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

// action-logs/<YYYY-MM-DD>/<run_id>-<attempt>-<target-slug>-<issue>.log
// `target` is a repo ("owner/name") or a workflow label; `issue` is optional.
function getLogPath({ date = new Date(), runId, attempt = '1', target, issue } = {}) {
  const name = [runId, attempt, target || 'unknown', issue]
    .filter(part => part !== undefined && part !== null && String(part) !== '')
    .map(sanitizeSlug)
    .join('-');
  return `${LOG_DIR}/${formatDate(date)}/${name}.log`;
}

// Known token shapes. Order matters little; each is replaced independently.
const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bbot\d{6,}:[A-Za-z0-9_-]{30,}/g,
  /\b\d{6,}:[A-Za-z0-9_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+\/=-]{16,}/gi,
];
const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|_KEY$|CREDENTIAL|AUTH)/i;

function redactSecrets(text, env = process.env) {
  // Workflow-command masks (::add-mask::<secret>) carry raw secrets, e.g. from
  // rotate-codex-auth.js; the runner never consumes them once stdout is
  // redirected into the log file, so blank them.
  let out = redactUrl(String(text).replace(/^::add-mask::.*$/gm, '::add-mask::***'));
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, (m, scheme) => (typeof scheme === 'string' ? `${scheme} ***` : '***'));
  }
  // Env secret values, longest first so a value containing another is fully masked.
  const values = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_ENV_NAME.test(name)) continue;
    for (const v of [value, ...String(value).split(/\r?\n/)]) {
      if (v.length > 0) values.add(v);
    }
  }
  for (const v of [...values].sort((x, y) => y.length - x.length)) {
    out = out.split(v).join('***');
  }
  return out;
}

function buildHeader(info = {}) {
  const lines = [
    ['run', info.runUrl],
    ['trigger', info.trigger],
    ['backend', info.backend],
    ['model', info.model],
    ['target', [info.target, info.issue].filter(Boolean).join('#')],
    ['started', info.startedAt],
    ['finished', info.finishedAt],
    ['status', info.status],
  ].map(([k, v]) => `# ${k}: ${v || 'unknown'}`);
  return `${lines.join('\n')}\n${'#'.repeat(40)}\n`;
}

// Redacts owner-injected secret values (issue #345) from the log before it is
// persisted to the-intern-data: GitHub's automatic `***` masking only covers
// the live Actions log, not this raw file. `values` is the name -> value map
// prepare-agent-secrets.js wrote; each value is masked per line (the runner's
// own masking granularity for multiline secrets) and also in its
// JSON-escaped form, since agent output often embeds values inside logged
// JSON. Very short fragments are skipped so a 1-2 character "secret" can't
// shred the whole log.
const MIN_REDACT_LENGTH = 4;
function redactSecretValues(content, values) {
  const fragments = new Set();
  for (const v of Object.values(values || {})) {
    if (typeof v !== 'string') continue;
    for (const line of v.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length < MIN_REDACT_LENGTH) continue;
      fragments.add(trimmed);
      const escaped = JSON.stringify(trimmed).slice(1, -1);
      if (escaped !== trimmed) fragments.add(escaped);
    }
    // A complete value is always masked, however short.
    if (v !== '') {
      fragments.add(v);
      const escaped = JSON.stringify(v).slice(1, -1);
      if (escaped !== v) fragments.add(escaped);
    }
  }
  let out = content;
  for (const f of [...fragments].sort((x, y) => y.length - x.length)) out = out.split(f).join('***');
  return out;
}

function readSecretValues(file) {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Args are passed as an array (execFileSync, not a shell) so none of
// remoteUrl/prefix/runId/commit-message ever go through shell
// interpretation, however they're generated upstream.
// stderr is always piped, never inherited: git prints the remote URL
// (token included) in some failure messages, and this process's stderr is
// echoed to the public Actions log by the workflow's upload step (issue
// #354) — only the redacted rethrow below may carry git's stderr onward.
function runGit(args, options = {}) {
  const { allowFailure = false, stdio: callerStdio, ...execOptions } = options;
  try {
    const stdio = callerStdio || ['pipe', 'pipe', 'pipe'];
    return execFileSync('git', args, { encoding: 'utf8', ...execOptions, stdio }).trim();
  } catch (err) {
    if (allowFailure) return '';
    const cmd = args.join(' ');
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${redactUrl(cmd)} failed: ${redactUrl(detail)}`);
  }
}

function ensureSafeDirectory(dir = process.cwd()) {
  runGit(['config', '--global', '--add', 'safe.directory', dir], { allowFailure: true });
}

async function resolveRemoteUrl() {
  const remoteUrl = await resolveDataRepoRemoteUrl();
  if (!remoteUrl) {
    throw new Error('the-intern-data remote is not configured (DATA_REPO_TOKEN or DATA_REPO_REMOTE_URL)');
  }
  return remoteUrl;
}

// Same retry-on-non-fast-forward shape as manage-codex-log.js's
// pushWithRetry: concurrent failures across different runs can race on this
// single shared branch.
function pushWithRetry(remoteUrl, gitOpts, prepare, { maxAttempts = 3, branch = BRANCH_NAME } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    runGit(['checkout', '--detach'], { ...gitOpts, allowFailure: true });
    runGit(['branch', '-D', branch], { ...gitOpts, allowFailure: true });
    runGit(['fetch', remoteUrl, `${branch}:${branch}`], { ...gitOpts, allowFailure: true });

    prepare();

    try {
      runGit(['push', remoteUrl, branch], gitOpts);
      return;
    } catch (err) {
      const isRejected = /non-fast-forward|fetch first/i.test(err.message);
      if (isRejected && attempt < maxAttempts) {
        console.warn(`Push to ${branch} was rejected (attempt ${attempt}/${maxAttempts}), retrying: ${err.message}`);
        continue;
      }
      throw err;
    }
  }
}

function isExpiredDir(dirName, now = new Date(), days = RETENTION_DAYS) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dirName)) return false;
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return dirName < formatDate(cutoff);
}

// Runs `fn(worktreeDir, gitOpts)` in a throwaway detached worktree so the
// caller's own checkout never ends up on the log branch.
async function withWorktree(fn, branch = BRANCH_NAME) {
  ensureSafeDirectory();
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-log-'));
  const gitOpts = { cwd: worktreeDir };
  try {
    runGit(['worktree', 'add', '--detach', worktreeDir]);
    ensureSafeDirectory(worktreeDir);
    runGit(['config', 'user.name', 'the-intern-bot[bot]'], { ...gitOpts, allowFailure: true });
    runGit(['config', 'user.email', '308992161+the-intern-bot[bot]@users.noreply.github.com'], { ...gitOpts, allowFailure: true });
    return await fn(worktreeDir, gitOpts);
  } finally {
    runGit(['branch', '-D', branch], { ...gitOpts, allowFailure: true });
    runGit(['worktree', 'remove', '--force', worktreeDir], { allowFailure: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    runGit(['branch', '-D', `${branch}-squashed`], { allowFailure: true });
  }
}

// Best-effort: a failure here must never fail the job — it only warns.
async function saveRunLog({ logFile = '/tmp/run.log', info = {}, env = process.env, now = new Date(), secretValuesFile = '/tmp/agent-secrets.values.json' } = {}) {
  if (!info.runId) {
    console.log('Skipping run log upload: missing runId.');
    return;
  }
  if (!fs.existsSync(logFile)) {
    console.log(`No run log at ${logFile}; nothing to save.`);
    return;
  }

  let content;
  try {
    content = fs.readFileSync(logFile, 'utf8');
  } catch (err) {
    console.warn(`::warning::Could not read run log ${logFile}: ${err.message}`);
    return;
  }
  if (!content.trim()) {
    console.log('Run log is empty; nothing to save.');
    return;
  }
  // Redact before truncating so a token straddling the cut can't survive.
  content = redactSecrets(content, env);
  // Owner-injected secret values (issue #345): exact-value masking from the
  // values file prepare-agent-secrets.js wrote.
  const secretValues = readSecretValues(secretValuesFile);
  if (secretValues) content = redactSecretValues(content, secretValues);
  const contentBytes = Buffer.from(content, 'utf8');
  if (contentBytes.length > MAX_LOG_BYTES) {
    let start = contentBytes.length - MAX_LOG_BYTES;
    // Slicing by raw byte count can land mid-character; skip forward past any
    // leading UTF-8 continuation bytes (10xxxxxx) so the kept tail decodes cleanly.
    while (start < contentBytes.length && (contentBytes[start] & 0xc0) === 0x80) start++;
    content = contentBytes.subarray(start).toString('utf8');
  }
  let startedAt = info.startedAt;
  if (!startedAt) {
    try { startedAt = fs.statSync(logFile).birthtime.toISOString(); } catch { /* unknown */ }
  }
  const body = redactSecrets(buildHeader({ ...info, startedAt, finishedAt: info.finishedAt || now.toISOString() }), env) + content;

  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    console.warn(`::warning::Skipping run log upload: ${err.message}`);
    return;
  }

  const relPath = getLogPath({ date: now, runId: info.runId, attempt: info.attempt, target: info.target, issue: info.issue });
  try {
    await withWorktree((worktreeDir, gitOpts) => {
      pushWithRetry(remoteUrl, gitOpts, () => {
        try {
          runGit(['checkout', '--orphan', BRANCH_NAME], gitOpts);
          runGit(['rm', '-rf', '--ignore-unmatch', '.'], gitOpts);
        } catch {
          runGit(['checkout', BRANCH_NAME], gitOpts);
        }

        const destPath = path.join(worktreeDir, relPath);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, body, 'utf8');

        runGit(['add', '--', relPath], gitOpts);
        runGit(['commit', '-m', `action-log: run ${info.runId}`], gitOpts);
      });
    });
    console.log(`Pushed run log to the-intern-data:${BRANCH_NAME}/${relPath}`);
  } catch (err) {
    console.warn(`::warning::Failed to push run log: ${redactSecrets(err.message, env)}`);
  }
}

// Daily retention: drop day directories older than RETENTION_DAYS and squash
// the branch into one orphan commit (force-push guarded by a lease), so the
// deleted logs are no longer reachable from the branch's history. Tradeoff:
// no history of the log branch itself, which is fine for ephemeral logs.
async function pruneRunLogs({ now = new Date(), days = RETENTION_DAYS, maxAttempts = 3 } = {}) {
  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    console.warn(`::warning::Skipping run log prune: ${err.message}`);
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

        const logRoot = path.join(worktreeDir, LOG_DIR);
        const dirs = fs.existsSync(logRoot) ? fs.readdirSync(logRoot) : [];
        const expired = dirs.filter(d => isExpiredDir(d, now, days));
        if (expired.length === 0) {
          console.log('No expired action-log directories.');
          return { deleted: [] };
        }
        for (const d of expired) runGit(['rm', '-rq', '--', `${LOG_DIR}/${d}`], gitOpts);

        runGit(['checkout', '--orphan', `${BRANCH_NAME}-squashed`], gitOpts);
        runGit(['commit', '--allow-empty', '-m', `action-logs: prune logs older than ${days} days`], gitOpts);
        try {
          runGit(['push', `--force-with-lease=refs/heads/${BRANCH_NAME}:${oldSha}`, remoteUrl, `HEAD:refs/heads/${BRANCH_NAME}`], gitOpts);
          console.log(`Pruned ${expired.length} action-log day director${expired.length === 1 ? 'y' : 'ies'}: ${expired.join(', ')}`);
          return { deleted: expired };
        } catch (err) {
          if (attempt < maxAttempts) {
            console.warn(`Prune push rejected (attempt ${attempt}/${maxAttempts}), retrying: ${err.message}`);
            runGit(['checkout', '--detach'], { ...gitOpts, allowFailure: true });
            runGit(['branch', '-D', `${BRANCH_NAME}-squashed`], { ...gitOpts, allowFailure: true });
            continue;
          }
          throw err;
        }
      }
    });
  } catch (err) {
    console.warn(`::warning::Failed to prune run logs: ${redactSecrets(err.message)}`);
    return { deleted: [] };
  }
}

function infoFromEnv(env = process.env) {
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  return {
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT || '1',
    runUrl: env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '',
    trigger: env.RUN_LOG_TRIGGER || env.GITHUB_EVENT_NAME,
    backend: env.RUN_LOG_BACKEND,
    model: env.RUN_LOG_MODEL,
    target: env.RUN_LOG_TARGET,
    issue: env.RUN_LOG_ISSUE,
    startedAt: env.RUN_LOG_STARTED,
    status: env.RUN_LOG_STATUS,
  };
}

if (require.main === module) {
  // Best-effort contract (issue #354): never fail the job over a debugging
  // aid. Sync throws and rejections alike end up here as a redacted public
  // warning, and the exit code is pinned to 0 so a stray process.exitCode
  // set anywhere can't fail the step either. (A crash before this block —
  // e.g. a broken require — still exits non-zero; the workflow step's own
  // `exit 0` wrapper covers that.)
  (async () => {
    try {
      if (process.argv.includes('--prune')) {
        await pruneRunLogs();
      } else {
        // Claude transcripts first (issue #395) so any warning it prints
        // lands in $LOG_FILE before saveRunLog snapshots it.
        try {
          await require('./manage-claude-log.js').saveClaudeLog({ info: infoFromEnv() });
        } catch (err) {
          console.warn(`::warning::Unexpected error saving Claude logs: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
        }
        await saveRunLog({ logFile: process.env.LOG_FILE || undefined, info: infoFromEnv(), secretValuesFile: process.env.SECRET_VALUES_FILE || undefined });
      }
    } catch (err) {
      console.warn(`::warning::Unexpected error handling run log: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    }
    process.exitCode = 0;
  })();
}

module.exports = {
  BRANCH_NAME, LOG_DIR, RETENTION_DAYS, MAX_LOG_BYTES,
  getLogPath, redactSecrets, redactSecretValues, buildHeader, isExpiredDir, saveRunLog, pruneRunLogs, infoFromEnv,
  // Shared with save-agent-report.js and manage-claude-log.js (generic over the branch name).
  runGit, ensureSafeDirectory, resolveRemoteUrl, pushWithRetry, withWorktree, sanitizeSlug, formatDate,
};
