// Persists a scheduled LLM agent's final report (issue #390) to an orphan
// branch of the private the-intern-data repo, one Markdown file per run:
//   <YYYY-MM-DD>/<run_id>-<attempt>-<repo-slug>.md   on branch `<agent>-reports`
// The text is the same content that went to Telegram (the sentinel
// send-telegram.js accumulates), else the session's JSON `result`; if neither
// exists a stub says so, so failed/empty runs are visible. Opt-in per agent via
// `save_report: true` in agentic.yaml. Best-effort like manage-run-log.js:
// never fails the job, never echoes the report to the public Actions log.
const fs = require('fs');
const path = require('path');
const { readAgentFileIfExists, isAgentRegularFile } = require('./lib/agent-file.js');
const {
  runGit, resolveRemoteUrl, pushWithRetry, withWorktree, sanitizeSlug, formatDate, redactSecrets,
} = require('./manage-run-log.js');

const DEFAULT_BRANCH = 'security-reports';

function getReportPath({ date = new Date(), runId, attempt = '1', target } = {}) {
  const name = [runId, attempt, target || 'unknown'].map(p => sanitizeSlug(p)).join('-');
  return `${formatDate(date)}/${name}.md`;
}

// Both inputs are agent-written and read as root; anything but a plain
// regular file counts as absent.
function readIfExists(file) {
  try { return readAgentFileIfExists(file, { maxBytes: 8 * 1024 * 1024 }) || ''; } catch { return ''; }
}

// Picks the report text: Telegram-sent text > session `result` > '' (stub).
function resolveReportText({ sentFile, resultFile }) {
  const sent = readIfExists(sentFile).trim();
  if (sent) return { text: sent, source: 'telegram' };
  try {
    const parsed = JSON.parse(readIfExists(resultFile));
    if (parsed && !parsed.is_error && typeof parsed.result === 'string' && parsed.result.trim()) {
      return { text: parsed.result.trim(), source: 'session-result' };
    }
  } catch { /* unparsable/missing result */ }
  return { text: '', source: 'none' };
}

function buildReport(info, { text, source }) {
  const header = [
    ['run', info.runUrl], ['target', info.target], ['commit', info.commit],
    ['backend', info.backend], ['model', info.model],
    ['started', info.startedAt], ['finished', info.finishedAt],
    ['job status', info.status],
    ['telegram sent', info.telegramSent ? 'yes' : 'no'],
    ['report source', source],
  ].map(([k, v]) => `- **${k}:** ${v || 'unknown'}`).join('\n');
  const body = text || '_No report: the session produced no usable output (empty, errored, or never ran to completion)._';
  return `# ${info.agent || 'agent'} report\n\n${header}\n\n---\n\n${body}\n`;
}

async function saveAgentReport({ info, sentFile = '/tmp/telegram-sent', resultFile = '/tmp/result.json', branch = DEFAULT_BRANCH, env = process.env, now = new Date() } = {}) {
  if (!info || !info.runId) {
    console.log('Skipping report save: missing runId.');
    return { saved: false };
  }
  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    console.warn(`::warning::Skipping report save: ${err.message}`);
    return { saved: false };
  }
  const resolved = resolveReportText({ sentFile, resultFile });
  const body = redactSecrets(buildReport({ ...info, finishedAt: info.finishedAt || now.toISOString() }, resolved), env);
  const relPath = getReportPath({ date: now, runId: info.runId, attempt: info.attempt, target: info.target });
  try {
    await withWorktree((worktreeDir, gitOpts) => {
      pushWithRetry(remoteUrl, gitOpts, () => {
        try {
          runGit(['checkout', '--orphan', branch], gitOpts);
          runGit(['rm', '-rf', '--ignore-unmatch', '.'], gitOpts);
        } catch {
          runGit(['checkout', branch], gitOpts);
        }
        const dest = path.join(worktreeDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, body, 'utf8');
        runGit(['add', '--', relPath], gitOpts);
        runGit(['commit', '-m', `report: run ${info.runId} ${info.target || ''}`.trim()], gitOpts);
      }, { branch });
    }, branch);
    console.log(`Saved report to the-intern-data:${branch}/${relPath}`);
    return { saved: true, relPath, source: resolved.source };
  } catch (err) {
    console.warn(`::warning::Failed to save report: ${redactSecrets(err.message, env)}`);
    return { saved: false };
  }
}

function infoFromEnv(env = process.env) {
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  return {
    agent: env.REPORT_AGENT,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT || '1',
    runUrl: env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '',
    target: env.REPORT_TARGET,
    commit: env.REPORT_COMMIT,
    backend: env.REPORT_BACKEND,
    model: env.REPORT_MODEL,
    startedAt: env.REPORT_STARTED,
    status: env.REPORT_STATUS,
    telegramSent: isAgentRegularFile(env.TELEGRAM_SENT_SENTINEL_PATH || '/tmp/telegram-sent'),
  };
}

if (require.main === module) {
  (async () => {
    try {
      await saveAgentReport({
        info: infoFromEnv(),
        sentFile: process.env.TELEGRAM_SENT_SENTINEL_PATH || '/tmp/telegram-sent',
        branch: process.env.REPORT_BRANCH || DEFAULT_BRANCH,
      });
    } catch (err) {
      console.warn(`::warning::Unexpected error saving report: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    }
    process.exitCode = 0;
  })();
}

module.exports = { DEFAULT_BRANCH, getReportPath, resolveReportText, buildReport, saveAgentReport, infoFromEnv };
