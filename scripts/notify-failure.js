// Sends a Telegram message to the admin chat whenever a dispatch/telegram
// workflow run fails, regardless of who or what triggered that run — the
// owner's Telegram chat is a fixed destination we can always reach, unlike
// a GitHub thread tied to whatever triggered this specific run.
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

// Last lines of an optional error-log file, secrets redacted and bounded so
// the alert shows *why* something failed (issue #369).
function readErrorTail(file, maxLines = 8, maxChars = 800) {
  if (!file) return '';
  let fd;
  try {
    // The log may sit somewhere the (less-trusted) agent can write. Refuse
    // symlinks and anything not a regular file owned by us, so it can't be
    // pointed at a secret file and have that relayed to Telegram.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return '';
    const text = fs.readFileSync(fd, 'utf8')
      .replace(/:\/\/[^/@\s]+@/g, '://***@')
      .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '***');
    const tail = text.split('\n').filter(l => l.trim()).slice(-maxLines).join('\n');
    return tail.length > maxChars ? `…${tail.slice(-maxChars)}` : tail;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function main() {
  const workflowName = process.env.WORKFLOW_NAME || 'workflow';
  const repo = process.env.REPO || '';
  const runUrl = process.env.RUN_URL;
  const failedJobs = (process.env.FAILED_JOBS || '').trim().replace(/\s+/g, ', ') || 'unknown job';
  const targetRepo = process.env.TARGET_REPO || '';
  const issueNumber = process.env.ISSUE_NUMBER || '';

  if (!runUrl) {
    console.error('Error: RUN_URL environment variable is required.');
    process.exit(1);
  }

  const context = targetRepo
    ? `${targetRepo}${issueNumber ? `#${issueNumber}` : ''}`
    : 'unknown (failed before trigger was parsed)';

  const lines = [
    `⚠️ ${repo} — ${workflowName} workflow failed`,
    '',
    `Failed job(s): ${failedJobs}`,
    `Triggered by: ${context}`,
    `Run: ${runUrl}`,
  ];
  const errorTail = readErrorTail(process.env.ERROR_LOG_FILE);
  if (errorTail) lines.push('', 'Error (last lines):', errorTail);
  const messageText = lines.join('\n');

  execFileSync(process.execPath, [path.join(__dirname, 'send-telegram.js'), messageText], {
    stdio: 'inherit',
    env: { ...process.env, CHAT_ID: process.env.TG_ADMIN_CHAT_ID },
  });
}

main();
