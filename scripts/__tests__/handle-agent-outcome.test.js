import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readResultText, readCodexEventsTail, writeOutcome, main } from '../handle-agent-outcome.js';
import { detectUsageLimit } from '../detect-usage-limit.js';
import { buildDispatchPayload } from '../manage-pending-retries.js';

// Codex's live limit message renders a curly apostrophe (U+2019); the reset
// time is the one from dispatcher run 53237150469. The rest of the wording is
// the template recovered from run 34002720228's codex-events.jsonl.
const CODEX_LIVE_LIMIT_MESSAGE =
  'You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:04 AM.';


describe('readResultText', () => {
  let tmpFile;

  afterEach(() => {
    if (tmpFile && fs.existsSync(tmpFile)) fs.rmSync(tmpFile);
  });

  function write(content) {
    tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'result-')), 'result.json');
    fs.writeFileSync(tmpFile, content);
    return tmpFile;
  }

  it('treats a missing file as an error with empty text', () => {
    expect(readResultText(path.join(os.tmpdir(), 'does-not-exist.json'))).toEqual({ isError: true, text: '' });
  });

  it('treats an empty file as an error with empty text', () => {
    expect(readResultText(write('   '))).toEqual({ isError: true, text: '' });
  });

  it('extracts the result field on success', () => {
    const file = write(JSON.stringify({ is_error: false, result: 'Opened PR #12' }));
    expect(readResultText(file)).toEqual({ isError: false, text: 'Opened PR #12' });
  });

  it('extracts the result field on failure', () => {
    const file = write(JSON.stringify({ is_error: true, result: 'Claude AI usage limit reached' }));
    expect(readResultText(file)).toEqual({ isError: true, text: 'Claude AI usage limit reached' });
  });

  it('falls back to output when result is absent', () => {
    const file = write(JSON.stringify({ is_error: false, output: 'from codex' }));
    expect(readResultText(file)).toEqual({ isError: false, text: 'from codex' });
  });

  it('treats unparseable JSON as an error, using the raw text', () => {
    const file = write('not json at all');
    expect(readResultText(file)).toEqual({ isError: true, text: 'not json at all' });
  });
});

describe('readCodexEventsTail', () => {
  let tmpFile;

  afterEach(() => {
    if (tmpFile) fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true });
  });

  function write(content) {
    tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-events-')), 'codex-events.jsonl');
    fs.writeFileSync(tmpFile, content);
    return tmpFile;
  }

  it('returns an empty string when the log file does not exist', () => {
    expect(readCodexEventsTail(path.join(os.tmpdir(), 'does-not-exist.jsonl'))).toBe('');
  });

  it('returns an empty string for a falsy logFile', () => {
    expect(readCodexEventsTail('')).toBe('');
    expect(readCodexEventsTail(undefined)).toBe('');
  });

  it('extracts the message from a trailing "error" event (run 34002720228)', () => {
    const lines = [
      JSON.stringify({ type: 'agent_message', message: 'working on it' }),
      JSON.stringify({
        type: 'error',
        message:
          "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:00 AM.",
      }),
    ];
    const file = write(lines.join('\n') + '\n');
    expect(readCodexEventsTail(file)).toBe(
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:00 AM."
    );
  });

  it('extracts the message from a trailing "turn.failed" event when it is the last line (run 34002720228)', () => {
    const lines = [
      JSON.stringify({
        type: 'error',
        message: "You've hit your usage limit. ... or try again at 2:00 AM.",
      }),
      JSON.stringify({
        type: 'turn.failed',
        error: { message: "You've hit your usage limit. ... or try again at 2:00 AM." },
      }),
    ];
    const file = write(lines.join('\n') + '\n');
    expect(readCodexEventsTail(file)).toBe("You've hit your usage limit. ... or try again at 2:00 AM.");
  });

  it('skips unrelated trailing events to find the last error/turn.failed message', () => {
    const lines = [
      JSON.stringify({ type: 'turn.failed', error: { message: 'first failure' } }),
      JSON.stringify({ type: 'agent_message', message: 'irrelevant trailing chatter' }),
    ];
    const file = write(lines.join('\n') + '\n');
    expect(readCodexEventsTail(file)).toBe('first failure');
  });

  it('tolerates malformed trailing lines and keeps scanning backward', () => {
    const lines = [
      JSON.stringify({ type: 'error', message: 'the real error' }),
      'not json at all',
    ];
    const file = write(lines.join('\n') + '\n');
    expect(readCodexEventsTail(file)).toBe('the real error');
  });

  it('returns the curly-apostrophe limit message from a live-shaped event stream (run 53237150469)', () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 't' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Reworking the PR now.' } }),
      JSON.stringify({ type: 'error', message: CODEX_LIVE_LIMIT_MESSAGE }),
      JSON.stringify({ type: 'turn.failed', error: { message: CODEX_LIVE_LIMIT_MESSAGE } }),
    ];
    expect(readCodexEventsTail(write(lines.join('\n') + '\n'))).toBe(CODEX_LIVE_LIMIT_MESSAGE);
  });

  it('ignores an error the session recovered from (a later turn.completed)', () => {
    const lines = [
      JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
    ];
    expect(readCodexEventsTail(write(lines.join('\n') + '\n'))).toBe('');
  });

  it('refuses to follow a symlink planted in place of the log', () => {
    const target = write(JSON.stringify({ type: 'error', message: 'secret' }) + '\n');
    const link = path.join(path.dirname(target), 'link.jsonl');
    fs.symlinkSync(target, link);
    expect(readCodexEventsTail(link)).toBe('');
  });

  it('finds the error in the tail of a very large log', () => {
    const filler = JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'x'.repeat(1000) } });
    const lines = Array.from({ length: 500 }, () => filler);
    lines.push(JSON.stringify({ type: 'turn.failed', error: { message: CODEX_LIVE_LIMIT_MESSAGE } }));
    expect(readCodexEventsTail(write(lines.join('\n') + '\n'))).toBe(CODEX_LIVE_LIMIT_MESSAGE);
  });

  it('returns an empty string when no error/turn.failed event is present', () => {
    const file = write(JSON.stringify({ type: 'agent_message', message: 'all good' }) + '\n');
    expect(readCodexEventsTail(file)).toBe('');
  });
});

describe('main', () => {
  const baseEnv = { RETRY_KEY: 'dispatcher:owner/repo#1', TG_ADMIN_CHAT_ID: '123', RUN_URL: 'https://example.test/run' };

  afterEach(() => {
    process.exitCode = 0;
  });

  // A promise plus externally-callable resolve/reject, so a test can assert on
  // state before persistence settles and control exactly when it does.
  function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // Mirrors real updateEntries's contract (fetch -> mutate -> push) without any
  // git I/O: applies `mutate` to a fixed `entries` snapshot and drops the
  // `entries` key from its return value, just like manage-pending-retries.js
  // does. Resolves as a real (queued-microtask) Promise rather than a plain
  // synchronous value, so a `main()` that dropped its `await updateEntriesFn(...)`
  // would destructure an unresolved Promise instead of the real result and fail
  // the assertions below.
  function fakeUpdateEntries(entries) {
    return vi.fn(async (mutate) => {
      const { entries: _next, ...rest } = mutate(entries);
      return rest;
    });
  }

  function deps(overrides = {}) {
    return {
      readResultText: vi.fn(() => ({ isError: false, text: '' })),
      readCodexEventsTail: vi.fn(() => ''),
      updateEntries: fakeUpdateEntries([]),
      sendTelegram: vi.fn(),
      buildDispatchPayload: vi.fn(() => null),
      detectUsageLimit: vi.fn(() => null),
      detectStalledWait: vi.fn(() => null),
      saveCodexLog: vi.fn(() => Promise.resolve()),
      writeOutcome: vi.fn(),
      ...overrides,
    };
  }

  it('clears a queued retry and pings "resumed" on success', async () => {
    const entries = [{ key: baseEnv.RETRY_KEY, retryCount: 1, maxRetries: 3 }];
    const d = deps({
      readResultText: vi.fn(() => ({ isError: false, text: '' })),
      updateEntries: fakeUpdateEntries(entries),
    });

    await main(baseEnv, d);

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/resumed/);
  });

  it('sends nothing on success when no retry was queued', async () => {
    const d = deps({ readResultText: vi.fn(() => ({ isError: false, text: '' })) });

    await main(baseEnv, d);

    expect(d.sendTelegram).not.toHaveBeenCalled();
  });

  describe('stalled-wait backstop', () => {
    it('pings the maintainer when the final text reads as a "waiting for X" message', async () => {
      const d = deps({
        readResultText: vi.fn(() => ({ isError: false, text: 'Waiting on the Playwright run to finish generating baselines.' })),
        detectStalledWait: vi.fn(() => ({ matchedText: 'Waiting on' })),
      });

      await main(baseEnv, d);

      expect(d.sendTelegram).toHaveBeenCalledTimes(1);
      expect(d.sendTelegram.mock.calls[0][1]).toMatch(/ended its turn on a "waiting" message/);
      expect(d.sendTelegram.mock.calls[0][1]).toContain('Waiting on');
    });

    it('does not ping when the final text does not match a stalled-wait pattern', async () => {
      const d = deps({
        readResultText: vi.fn(() => ({ isError: false, text: 'Opened PR #12.' })),
        detectStalledWait: vi.fn(() => null),
      });

      await main(baseEnv, d);

      expect(d.sendTelegram).not.toHaveBeenCalled();
    });

    it('also pings alongside the "resumed" ping when both a queued retry clears and the text stalls', async () => {
      const entries = [{ key: baseEnv.RETRY_KEY, retryCount: 1, maxRetries: 3 }];
      const d = deps({
        readResultText: vi.fn(() => ({ isError: false, text: 'Will check back once the build finishes.' })),
        detectStalledWait: vi.fn(() => ({ matchedText: 'Will check back' })),
        updateEntries: fakeUpdateEntries(entries),
      });

      await main(baseEnv, d);

      expect(d.sendTelegram).toHaveBeenCalledTimes(2);
      expect(d.sendTelegram.mock.calls[0][1]).toMatch(/resumed/);
      expect(d.sendTelegram.mock.calls[1][1]).toMatch(/ended its turn on a "waiting" message/);
    });
  });

  it('waits for updateEntries to resolve before pinging "resumed" on success', async () => {
    const entries = [{ key: baseEnv.RETRY_KEY, retryCount: 1, maxRetries: 3 }];
    const control = deferred();
    const d = deps({
      readResultText: vi.fn(() => ({ isError: false, text: '' })),
      updateEntries: vi.fn((mutate) => control.promise.then(() => {
        const { entries: _next, ...rest } = mutate(entries);
        return rest;
      })),
    });

    const result = main(baseEnv, d);
    await Promise.resolve();
    await Promise.resolve();
    expect(d.sendTelegram).not.toHaveBeenCalled();

    control.resolve();
    await result;

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/resumed/);
  });

  it('does not fail the step when clearing a retry on success rejects', async () => {
    const d = deps({
      readResultText: vi.fn(() => ({ isError: false, text: '' })),
      updateEntries: vi.fn(() => Promise.reject(new Error('push rejected'))),
    });

    await expect(main(baseEnv, d)).resolves.not.toThrow();
    expect(d.sendTelegram).not.toHaveBeenCalled();
  });

  it('queues a retry and pings "queued" on a usage-limit stall', async () => {
    const d = deps({
      readResultText: vi.fn(() => ({ isError: true, text: 'usage limit reached' })),
      detectUsageLimit: vi.fn(() => ({ matchedText: 'usage limit reached', retryAfter: '2026-08-03T12:00:00.000Z' })),
      buildDispatchPayload: vi.fn(() => ({ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: {} })),
      updateEntries: fakeUpdateEntries([]),
    });

    await main(baseEnv, d);

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/queued to auto-resume/);
  });

  it('waits for updateEntries to resolve before pinging "queued" on a usage-limit stall', async () => {
    const control = deferred();
    const d = deps({
      readResultText: vi.fn(() => ({ isError: true, text: 'usage limit reached' })),
      detectUsageLimit: vi.fn(() => ({ matchedText: 'usage limit reached', retryAfter: '2026-08-03T12:00:00.000Z' })),
      buildDispatchPayload: vi.fn(() => ({ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: {} })),
      updateEntries: vi.fn((mutate) => control.promise.then(() => {
        const { entries: _next, ...rest } = mutate([]);
        return rest;
      })),
    });

    const result = main(baseEnv, d);
    await Promise.resolve();
    await Promise.resolve();
    expect(d.sendTelegram).not.toHaveBeenCalled();

    control.resolve();
    await result;

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/queued to auto-resume/);
  });

  it('alerts on exhausted retry budget instead of queuing again', async () => {
    const entries = [
      { key: baseEnv.RETRY_KEY, retryCount: 3, maxRetries: 3, source: 'dispatcher', dispatch: {}, retryAfter: '2026-08-03T00:00:00.000Z' },
    ];
    const d = deps({
      readResultText: vi.fn(() => ({ isError: true, text: 'usage limit reached' })),
      detectUsageLimit: vi.fn(() => ({ matchedText: 'usage limit reached', retryAfter: '2026-08-03T12:00:00.000Z' })),
      buildDispatchPayload: vi.fn(() => ({ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: {} })),
      updateEntries: fakeUpdateEntries(entries),
    });

    await main(baseEnv, d);

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/used up all/);
  });

  it('falls back to the generic failure notification when queuing a stall fails', async () => {
    const d = deps({
      readResultText: vi.fn(() => ({ isError: true, text: 'usage limit reached' })),
      detectUsageLimit: vi.fn(() => ({ matchedText: 'usage limit reached', retryAfter: '2026-08-03T12:00:00.000Z' })),
      buildDispatchPayload: vi.fn(() => ({ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: {} })),
      updateEntries: vi.fn(() => Promise.reject(new Error('push rejected'))),
    });

    await expect(main(baseEnv, d)).resolves.not.toThrow();
    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/queuing the auto-retry failed/);
  });

  it('falls back to the generic failure notification when a stall has no dispatch payload', async () => {
    const d = deps({
      readResultText: vi.fn(() => ({ isError: true, text: 'usage limit reached' })),
      detectUsageLimit: vi.fn(() => ({ matchedText: 'usage limit reached', retryAfter: '2026-08-03T12:00:00.000Z' })),
      buildDispatchPayload: vi.fn(() => null),
    });

    await main(baseEnv, d);

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/ran into an error/);
    expect(d.updateEntries).not.toHaveBeenCalled();
  });

  it('sends the generic failure notification for a non-stall failure', async () => {
    const d = deps({ readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })) });

    await main(baseEnv, d);

    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/ran into an error/);
    expect(d.updateEntries).not.toHaveBeenCalled();
  });

  it('saves the codex event log on a codex-backend failure', async () => {
    const d = deps({ readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })) });

    await main(
      {
        ...baseEnv,
        BACKEND: 'codex',
        GITHUB_RUN_ID: '999',
        TARGET_REPO: 'owner/repo',
        ISSUE_NUMBER: '42',
        CODEX_EVENTS_FILE: '/tmp/custom-codex-events.jsonl',
      },
      d
    );

    expect(d.saveCodexLog).toHaveBeenCalledTimes(1);
    expect(d.saveCodexLog).toHaveBeenCalledWith({
      targetRepo: 'owner/repo',
      issueNumber: '42',
      runId: '999',
      logFile: '/tmp/custom-codex-events.jsonl',
    });
    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).not.toMatch(/some other crash/);
  });

  it('lets saveCodexLog fall back to its default log path when CODEX_EVENTS_FILE is unset', async () => {
    const d = deps({ readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })) });

    await main({ ...baseEnv, BACKEND: 'codex', GITHUB_RUN_ID: '999' }, d);

    expect(d.saveCodexLog).toHaveBeenCalledWith(
      expect.objectContaining({ logFile: undefined })
    );
  });

  it('keys the codex log by chat id when ISSUE_NUMBER is unset (telegram-session.yml calls)', async () => {
    const d = deps({ readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })) });

    await main(
      { ...baseEnv, BACKEND: 'codex', GITHUB_RUN_ID: '999', TARGET_REPO: 'owner/repo', RETRY_CHAT_ID: '555' },
      d
    );

    expect(d.saveCodexLog).toHaveBeenCalledWith(
      expect.objectContaining({ targetRepo: 'owner/repo', issueNumber: 'telegram-555', runId: '999' })
    );
  });

  it('does not save the codex event log on a claude-backend failure', async () => {
    const d = deps({ readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })) });

    await main({ ...baseEnv, BACKEND: 'claude' }, d);

    expect(d.saveCodexLog).not.toHaveBeenCalled();
  });

  describe('codex-events.jsonl fallback for usage-limit detection (issue #205)', () => {
    const codexMessage =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:00 AM.";

    it('feeds the codex-events.jsonl tail into detectUsageLimit when result.json came back empty', async () => {
      const d = deps({
        readResultText: vi.fn(() => ({ isError: true, text: '' })),
        readCodexEventsTail: vi.fn(() => codexMessage),
        detectUsageLimit: vi.fn(() => ({ matchedText: "you've hit your usage limit", retryAfter: '2026-08-03T12:00:00.000Z' })),
        buildDispatchPayload: vi.fn(() => ({ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: {} })),
      });

      await main({ ...baseEnv, BACKEND: 'codex', GITHUB_RUN_ID: '999' }, d);

      expect(d.readCodexEventsTail).toHaveBeenCalledWith('/tmp/codex-events.jsonl');
      expect(d.detectUsageLimit).toHaveBeenCalledWith(codexMessage);
      expect(d.sendTelegram).toHaveBeenCalledTimes(1);
      expect(d.sendTelegram.mock.calls[0][1]).toMatch(/queued to auto-resume/);
    });

    it('reads the codex-events.jsonl tail from CODEX_EVENTS_FILE when set', async () => {
      const d = deps({
        readResultText: vi.fn(() => ({ isError: true, text: '' })),
        readCodexEventsTail: vi.fn(() => codexMessage),
      });

      await main({ ...baseEnv, BACKEND: 'codex', GITHUB_RUN_ID: '999', CODEX_EVENTS_FILE: '/tmp/custom-codex-events.jsonl' }, d);

      expect(d.readCodexEventsTail).toHaveBeenCalledWith('/tmp/custom-codex-events.jsonl');
    });

    it('still checks result.json text when the codex-events.jsonl tail has no error', async () => {
      const d = deps({
        readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })),
      });

      await main({ ...baseEnv, BACKEND: 'codex', GITHUB_RUN_ID: '999' }, d);

      expect(d.readCodexEventsTail).toHaveBeenCalled();
      expect(d.detectUsageLimit).toHaveBeenCalledWith('some other crash');
    });

    it('falls back to the generic failure notification when the codex-events.jsonl tail has no error message either', async () => {
      const d = deps({
        readResultText: vi.fn(() => ({ isError: true, text: '' })),
        readCodexEventsTail: vi.fn(() => ''),
      });

      await main({ ...baseEnv, BACKEND: 'codex', GITHUB_RUN_ID: '999' }, d);

      expect(d.detectUsageLimit).toHaveBeenCalledWith('');
      expect(d.sendTelegram).toHaveBeenCalledTimes(1);
      expect(d.sendTelegram.mock.calls[0][1]).toMatch(/ran into an error/);
    });

    it('does not consult the codex-events.jsonl tail for a non-codex backend', async () => {
      const d = deps({ readResultText: vi.fn(() => ({ isError: true, text: '' })) });

      await main({ ...baseEnv, BACKEND: 'claude' }, d);

      expect(d.readCodexEventsTail).not.toHaveBeenCalled();
      expect(d.detectUsageLimit).toHaveBeenCalledWith('');
    });
  });

  it('still sends the generic failure notification when saving the codex log rejects', async () => {
    const d = deps({
      readResultText: vi.fn(() => ({ isError: true, text: 'some other crash' })),
      saveCodexLog: vi.fn(() => Promise.reject(new Error('push rejected'))),
    });

    await expect(main({ ...baseEnv, BACKEND: 'codex' }, d)).resolves.not.toThrow();
    expect(d.sendTelegram).toHaveBeenCalledTimes(1);
    expect(d.sendTelegram.mock.calls[0][1]).toMatch(/ran into an error/);
  });

  it('exits with an error and does not call any deps when RETRY_KEY is missing', async () => {
    const d = deps();

    await main({ ...baseEnv, RETRY_KEY: '' }, d);

    expect(process.exitCode).toBe(1);
    expect(d.readResultText).not.toHaveBeenCalled();
    expect(d.sendTelegram).not.toHaveBeenCalled();
  });
});

describe('writeOutcome', () => {
  it('appends outcome=<value> to GITHUB_OUTPUT', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-output-'));
    const file = path.join(dir, 'out');
    writeOutcome({ GITHUB_OUTPUT: file }, 'limited');
    expect(fs.readFileSync(file, 'utf8')).toBe('outcome=limited\n');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is a no-op without GITHUB_OUTPUT', () => {
    expect(() => writeOutcome({}, 'success')).not.toThrow();
  });
});

// End to end with the real detector and dispatch-payload builder: only the
// pending-retries git I/O, Telegram and the codex-log upload are faked.
describe('main: Codex usage-limit stalls from the 2027-01-02 dispatcher runs', () => {
  let dir;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
    process.exitCode = 0;
  });

  function setup({ resultJson, events, eventName, eventPayload, env }) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-e2e-'));
    const resultFile = path.join(dir, 'result.json');
    const eventsFile = path.join(dir, 'codex-events.jsonl');
    const eventPath = path.join(dir, 'event.json');
    const outputFile = path.join(dir, 'github-output');
    fs.writeFileSync(resultFile, JSON.stringify(resultJson));
    fs.writeFileSync(eventsFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    fs.writeFileSync(eventPath, JSON.stringify(eventPayload));
    let entries = [];
    const updateEntries = vi.fn(async (mutate) => {
      const { entries: next, ...rest } = mutate(entries);
      entries = next;
      return rest;
    });
    const sendTelegram = vi.fn();
    const fullEnv = {
      BACKEND: 'codex',
      RESULT_FILE: resultFile,
      CODEX_EVENTS_FILE: eventsFile,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputFile,
      GITHUB_WORKSPACE: process.cwd(),
      WORKFLOW_FILE: 'dispatcher.yml',
      DISPATCH_REF: 'main',
      RETRY_SOURCE: 'dispatcher',
      MAX_RETRIES: '3',
      TG_ADMIN_CHAT_ID: '123',
      RUN_URL: 'https://example.test/run',
      ...env,
    };
    const d = {
      updateEntries,
      sendTelegram,
      detectUsageLimit,
      buildDispatchPayload,
      detectStalledWait: () => null,
      saveCodexLog: vi.fn(() => Promise.resolve()),
    };
    return {
      run: () => main(fullEnv, d),
      entries: () => entries,
      outcome: () => fs.readFileSync(outputFile, 'utf8'),
      sendTelegram,
    };
  }

  const limitEvents = (before = []) => [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.started' },
    ...before,
    { type: 'error', message: CODEX_LIVE_LIMIT_MESSAGE },
    { type: 'turn.failed', error: { message: CODEX_LIVE_LIMIT_MESSAGE } },
  ];

  it('issue-tied run: limit hit mid-rework after an agent message is reported limited and queues a retry (run 53237150469)', async () => {
    const midRework = 'Rebased onto main; now addressing the review comments.';
    const t = setup({
      // codex wrote an earlier agent message, so result.json alone looks fine.
      resultJson: { result: midRework, is_error: false },
      events: limitEvents([{ type: 'item.completed', item: { type: 'agent_message', text: midRework } }]),
      eventName: 'repository_dispatch',
      eventPayload: { action: 'the-intern-dispatch', client_payload: { target_repo: 'TheDeepestSpace/tbgwaf', issue_number: '575' } },
      env: { RETRY_KEY: 'dispatcher:TheDeepestSpace/tbgwaf#575', TARGET_REPO: 'TheDeepestSpace/tbgwaf', ISSUE_NUMBER: '575' },
    });

    await t.run();

    expect(t.outcome()).toBe('outcome=limited\n');
    const [entry] = t.entries();
    expect(entry).toMatchObject({
      key: 'dispatcher:TheDeepestSpace/tbgwaf#575',
      issueNumber: '575',
      retryCount: 0,
      dispatch: { type: 'repository_dispatch', eventType: 'the-intern-dispatch' },
    });
    expect(entry.matchedText).toBe('You\u2019ve hit your usage limit');
    const retryAt = new Date(entry.retryAfter);
    expect(retryAt.getHours()).toBe(4);
    expect(retryAt.getMinutes()).toBe(4);
    expect(t.sendTelegram.mock.calls[0][1]).toMatch(/queued to auto-resume/);
  });

  it('issue-tied run: limit with an empty result.json is reported limited and queues a retry (run 53237272017)', async () => {
    const t = setup({
      resultJson: { result: '', is_error: true },
      events: limitEvents(),
      eventName: 'repository_dispatch',
      eventPayload: { action: 'the-intern-dispatch', client_payload: {} },
      env: { RETRY_KEY: 'dispatcher:TheDeepestSpace/tbgwaf#575', TARGET_REPO: 'TheDeepestSpace/tbgwaf', ISSUE_NUMBER: '575' },
    });

    await t.run();

    expect(t.outcome()).toBe('outcome=limited\n');
    expect(t.entries()).toHaveLength(1);
  });

  it('scheduled run with no issue number: limit at turn start is reported limited and queues a workflow_dispatch retry (run 53241482571)', async () => {
    const inputs = { dispatch: JSON.stringify({ prompt: 'TheDeepestSpace/urban-generator:.the-intern/prompts/x.md@$default', repo: 'TheDeepestSpace/urban-generator' }) };
    const t = setup({
      resultJson: { result: '', is_error: true },
      events: limitEvents(),
      eventName: 'workflow_dispatch',
      eventPayload: { inputs },
      env: { RETRY_KEY: 'dispatcher:TheDeepestSpace/urban-generator', TARGET_REPO: 'TheDeepestSpace/urban-generator', ISSUE_NUMBER: '' },
    });

    await t.run();

    expect(t.outcome()).toBe('outcome=limited\n');
    const [entry] = t.entries();
    expect(entry).toMatchObject({
      key: 'dispatcher:TheDeepestSpace/urban-generator',
      targetRepo: 'TheDeepestSpace/urban-generator',
      issueNumber: null,
      dispatch: { type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs },
    });
    expect(t.sendTelegram.mock.calls[0][1]).toMatch(/TheDeepestSpace\/urban-generator hit a .*usage limit/);
  });

  it('a clean codex run is reported success and queues nothing', async () => {
    const t = setup({
      resultJson: { result: 'Done.', is_error: false },
      events: [{ type: 'turn.started' }, { type: 'turn.completed', usage: {} }],
      eventName: 'repository_dispatch',
      eventPayload: { action: 'the-intern-dispatch', client_payload: {} },
      env: { RETRY_KEY: 'dispatcher:o/r#1', TARGET_REPO: 'o/r', ISSUE_NUMBER: '1' },
    });

    await t.run();

    expect(t.outcome()).toBe('outcome=success\n');
    expect(t.entries()).toEqual([]);
  });

  it('a non-limit codex failure is reported failed', async () => {
    const t = setup({
      resultJson: { result: '', is_error: true },
      events: [{ type: 'turn.started' }, { type: 'turn.failed', error: { message: 'stream disconnected' } }],
      eventName: 'repository_dispatch',
      eventPayload: { action: 'the-intern-dispatch', client_payload: {} },
      env: { RETRY_KEY: 'dispatcher:o/r#1', TARGET_REPO: 'o/r', ISSUE_NUMBER: '1' },
    });

    await t.run();

    expect(t.outcome()).toBe('outcome=failed\n');
    expect(t.entries()).toEqual([]);
    expect(t.sendTelegram.mock.calls[0][1]).toMatch(/ran into an error/);
  });
});
