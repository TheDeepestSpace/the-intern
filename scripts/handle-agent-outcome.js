// Single entry point the dispatcher/telegram-session "Run agent" steps call
// after the agent process exits, replacing the old inline is_error check.
// On success it clears (and pings) any queued usage-limit retry for this
// key; on failure it detects a usage-limit stall and queues a retry instead
// of reporting it as failed (outcome=failed, which the workflow turns into a
// failed job + notify-failure alert).
const fs = require('fs');
const path = require('path');
const { readAgentFileIfExists, readAgentFileTail } = require('./lib/agent-file.js');
const { execFileSync } = require('child_process');
const { detectUsageLimit } = require('./detect-usage-limit');
const { detectStalledWait } = require('./detect-stalled-wait');
const { updateEntries, buildDispatchPayload } = require('./manage-pending-retries');
const { upsertStall, resolveEntry } = require('./pending-retries-store');
const { saveCodexLog } = require('./manage-codex-log');

// Mirrors extract-result.js's own extraction (data.result ?? data.output ?? data)
// so detection sees the same text a human would in session_result.txt.
function readResultText(resultFile) {
  // Agent-written file read by root: plain regular files only. A missing or
  // unsafe file is a failed session.
  let raw;
  try {
    raw = readAgentFileIfExists(resultFile);
  } catch (err) {
    console.warn(`::warning::${err.message}`);
    return { isError: true, text: '' };
  }
  if (!raw || !raw.trim()) return { isError: true, text: '' };
  try {
    const data = JSON.parse(raw);
    const value = data.result ?? data.output ?? data;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return { isError: !!data.is_error, text };
  } catch {
    return { isError: true, text: raw };
  }
}

// Codex's own crash text never reaches result.json reliably:
// normalize-codex-result.js only has `--output-last-message` to work with, so
// a turn that ends on `error`/`turn.failed` either leaves it empty (issue
// #205) or — when the limit hits mid-rework — still holds an earlier, unrelated
// agent message. The raw JSONL event stream is the one place the literal
// usage-limit text always lands, so this scans it backward for the last
// `error` / `turn.failed` message. A later `turn.completed` means the session
// recovered past that error, so the scan stops there and reports nothing.
//
// Agent-written file read by root: goes through readAgentFileTail (no
// symlinks/FIFOs, bounded read) like every other agent file here.
const CODEX_EVENTS_TAIL_BYTES = 256 * 1024;

function readCodexEventsTail(logFile) {
  if (!logFile) return '';
  let tail;
  try {
    tail = readAgentFileTail(logFile, CODEX_EVENTS_TAIL_BYTES);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`::warning::${err.message}`);
    return '';
  }
  const lines = tail.data.split('\n');
  // A truncated read starts mid-line; that fragment is never valid JSON.
  if (tail.truncated) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let event;
    try {
      event = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (event?.type === 'turn.completed') return '';
    if (event?.type === 'error' && typeof event.message === 'string') return event.message;
    if (event?.type === 'turn.failed' && typeof event.error?.message === 'string') return event.error.message;
  }
  return '';
}

// Lets later workflow steps (usage stats) see what this run actually was
// instead of the job status: this script deliberately never fails the step,
// so cleanup steps still run. `failed` makes the job's last step fail it
// (which triggers notify-failure); `limited` keeps it green (retry queued).
function writeOutcome(env, outcome) {
  if (!env.GITHUB_OUTPUT) return;
  try {
    fs.appendFileSync(env.GITHUB_OUTPUT, `outcome=${outcome}\n`);
  } catch (err) {
    console.warn(`::warning::Could not write outcome to GITHUB_OUTPUT: ${err.message}`);
  }
}

function sendTelegram(chatId, text) {
  if (!chatId) return;
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'send-telegram.js'), text], {
      stdio: 'inherit',
      timeout: 30_000,
      env: { ...process.env, CHAT_ID: chatId },
    });
  } catch (err) {
    console.error(`Failed to send Telegram message: ${err.message}`);
  }
}

function resolveMaxRetries(rawValue) {
  const parsed = Number(rawValue || 3);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  console.warn(`::warning::Ignoring invalid MAX_RETRIES="${rawValue}"; using 3.`);
  return 3;
}

// Orchestration entry point. `deps` lets tests inject fakes for the
// git-backed/network pieces (updateEntries, sendTelegram, buildDispatchPayload,
// detectUsageLimit, readResultText) while exercising the real branch logic.
async function main(env = process.env, deps = {}) {
  const {
    updateEntries: updateEntriesFn = updateEntries,
    sendTelegram: sendTelegramFn = sendTelegram,
    buildDispatchPayload: buildDispatchPayloadFn = buildDispatchPayload,
    detectUsageLimit: detectUsageLimitFn = detectUsageLimit,
    detectStalledWait: detectStalledWaitFn = detectStalledWait,
    readResultText: readResultTextFn = readResultText,
    readCodexEventsTail: readCodexEventsTailFn = readCodexEventsTail,
    saveCodexLog: saveCodexLogFn = saveCodexLog,
    writeOutcome: writeOutcomeFn = writeOutcome,
  } = deps;

  const workspace = env.GITHUB_WORKSPACE || process.cwd();
  const retryKey = env.RETRY_KEY;
  const retrySource = env.RETRY_SOURCE || 'dispatcher';
  const targetRepo = env.TARGET_REPO || '';
  const issueNumber = env.ISSUE_NUMBER || '';
  const retryChatId = env.RETRY_CHAT_ID || '';
  const adminChatId = env.TG_ADMIN_CHAT_ID || '';
  const maxRetries = resolveMaxRetries(env.MAX_RETRIES);
  const runUrl = env.RUN_URL || '';

  if (!retryKey) {
    console.error('handle-agent-outcome: RETRY_KEY is required');
    process.exitCode = 1;
    return;
  }

  const label = targetRepo
    ? `${targetRepo}${issueNumber ? `#${issueNumber}` : ''}`
    : retryChatId
      ? `telegram chat ${retryChatId}`
      : retryKey;

  const result = readResultTextFn(env.RESULT_FILE);
  const { text } = result;
  let { isError } = result;

  // Codex can hit its usage limit after already writing an agent message
  // (limit hit mid-rework), so result.json alone can look like a clean run.
  // The event stream's terminal error is authoritative for that.
  const codexTail = env.BACKEND === 'codex'
    ? readCodexEventsTailFn(env.CODEX_EVENTS_FILE || '/tmp/codex-events.jsonl')
    : '';
  const codexStall = codexTail ? detectUsageLimitFn(codexTail) : null;
  if (!isError && codexStall) {
    console.log(`::warning::result.json looked successful, but codex-events.jsonl ends on a usage-limit error ("${codexStall.matchedText}").`);
    isError = true;
  }

  // Pending-retries.json lives on a branch of this repo (agent-infra), not
  // whatever arbitrary repo TARGET_REPO points at — git ops below must run
  // against the outer checkout regardless of the caller step's own
  // working-directory.
  process.chdir(workspace);

  if (!isError) {
    console.log('Agent session completed.');
    let removed = null;
    try {
      ({ removed } = await updateEntriesFn((entries) => resolveEntry(entries, retryKey)));
    } catch (err) {
      // A pending-retries git failure here must not turn a successful agent
      // session into a failed workflow step, and must not skip the
      // stalled-wait check below.
      console.error(`::error::Could not clear the queued usage-limit retry: ${err.message}`);
    }
    writeOutcomeFn(env, 'success');
    if (removed) {
      console.log(`Resolved queued retry for ${retryKey} (had used ${removed.retryCount}/${removed.maxRetries} retries).`);
      sendTelegramFn(
        adminChatId,
        `✅ the-intern-bot resumed ${label} after a Claude usage-limit stall (${removed.retryCount} retr${removed.retryCount === 1 ? 'y' : 'ies'} used).`
      );
    }

    // Backstop for issue #173: a session can end cleanly on its own "waiting
    // on X to finish" / "will check back" message — not an error, just false
    // reassurance, since nothing ever re-enters a one-shot session to check
    // on X. Flag it to the maintainer so the stranded work gets picked up
    // manually; this doesn't block or alter anything the session already did.
    const stalledWait = detectStalledWaitFn(text);
    if (stalledWait) {
      console.log(`::warning::Session on ${label} ended on a "waiting for X" style message ("${stalledWait.matchedText}") that nothing will resume automatically.`);
      sendTelegramFn(
        adminChatId,
        `⚠️ the-intern-bot: ${label} ended its turn on a "waiting" message ("${stalledWait.matchedText}") but this was a one-shot session — nothing will check back on its own. Manual follow-up needed. Run: ${runUrl}`
      );
    }

    return;
  }

  console.log('::warning::Agent produced no usable output or reported an error');

  // codex has no equivalent of claude's --output-format json diagnostics; the
  // raw JSONL event stream captured to /tmp/codex-events.jsonl is the only
  // place a genuine codex crash shows up (issue #93/#134). Push it to
  // the-intern-data (private) before the container tears down, regardless of
  // whether this turns out to be a usage-limit stall or a generic failure —
  // never send any of it to Telegram or a shared-visibility artifact.
  // telegram-session.yml calls never set ISSUE_NUMBER (there's no issue/PR a
  // live chat session is tied to), which used to make saveCodexLog's own
  // `issueNumber` guard skip the upload entirely — silently losing the only
  // diagnostic for every telegram+codex failure (issue #232). Key those runs
  // by chat id instead so saveCodexLog still has something non-empty to path
  // on; manage-codex-log.js itself now falls back further if even that is
  // unavailable.
  if (env.BACKEND === 'codex') {
    try {
      await saveCodexLogFn({
        targetRepo,
        issueNumber: issueNumber || (retryChatId ? `telegram-${retryChatId}` : ''),
        runId: env.GITHUB_RUN_ID,
        logFile: env.CODEX_EVENTS_FILE || undefined,
      });
    } catch (err) {
      console.error(`::warning::Unexpected error saving codex log: ${err.message}`);
    }
  }

  // Prefer the codex event's own error text: it's the literal limit message
  // (with its "try again at" time), whereas result.json may hold an earlier,
  // unrelated agent message.
  if (codexStall) console.log('Detected the usage limit from the codex-events.jsonl tail.');
  const stall = codexStall || detectUsageLimitFn(text);
  const dispatch = stall
    ? buildDispatchPayloadFn({
        eventName: env.GITHUB_EVENT_NAME,
        eventPath: env.GITHUB_EVENT_PATH,
        workflowFile: env.WORKFLOW_FILE,
        ref: env.DISPATCH_REF,
      })
    : null;

  // `failed` makes the workflow's final "Fail job" step fail the job, which
  // triggers the notify-failure job's alert (issue #438) — so no alert here.
  writeOutcomeFn(env, stall && dispatch ? 'limited' : 'failed');

  if (stall && !dispatch) {
    console.error('::error::Detected a usage-limit stall but could not build a re-dispatch payload; reporting it as a generic failure.');
  }

  if (stall && dispatch) {
    let queued;
    try {
      queued = await updateEntriesFn((entries) =>
        upsertStall(entries, {
          key: retryKey,
          source: retrySource,
          targetRepo,
          issueNumber,
          chatId: retryChatId,
          matchedText: stall.matchedText,
          retryAfter: stall.retryAfter,
          maxRetries,
          dispatch,
        })
      );
    } catch (err) {
      // Never let a pending-retries git failure swallow the failure report.
      console.error(`::error::Could not queue the usage-limit retry: ${err.message}`);
      sendTelegramFn(
        adminChatId,
        `⚠️ the-intern-bot: ${label} hit a Claude usage limit, but queuing the auto-retry failed. Manual re-trigger needed. Run: ${runUrl}`
      );
      return;
    }

    const { entry, exhausted } = queued;
    if (exhausted) {
      console.log(`Retry budget exhausted for ${retryKey}.`);
      sendTelegramFn(
        adminChatId,
        `🛑 the-intern-bot: ${label} hit a Claude usage limit and used up all ${entry.retryCount}/${entry.maxRetries} auto-retries without resuming. Manual re-trigger needed. Run: ${runUrl}`
      );
    } else {
      console.log(`Queued retry for ${retryKey} (attempt ${entry.retryCount + 1}/${entry.maxRetries}, retry after ${entry.retryAfter}).`);
      sendTelegramFn(
        adminChatId,
        `⏸️ the-intern-bot: ${label} hit a Claude usage limit ("${stall.matchedText}") — queued to auto-resume after ${entry.retryAfter} (retry ${entry.retryCount + 1}/${entry.maxRetries}). Run: ${runUrl}`
      );
    }
    return;
  }

  // Not a usage-limit stall: outcome=failed (written above) fails the job at
  // its end, and notify-failure alerts the maintainer.
  console.log(`::error::Agent session on ${label} failed.`);
}

if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { readResultText, readCodexEventsTail, writeOutcome, main };
