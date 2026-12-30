import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getReportPath, resolveReportText, buildReport, saveAgentReport, DEFAULT_BRANCH } from '../save-agent-report.js';

const sh = (cmd, cwd) => execSync(cmd, { cwd, encoding: 'utf8', env: process.env }).trim();

describe('save-agent-report', () => {
  let originalCwd; let tmpRoot; let remote;
  const NOW = new Date('2026-12-22T13:00:00Z');
  const info = (extra = {}) => ({ agent: 'security_researcher', runId: '77', attempt: '1', target: 'acme/widgets', commit: 'abc123', backend: 'claude', model: 'm', status: 'success', telegramSent: true, ...extra });
  const write = (name, text) => { const f = path.join(tmpRoot, name); fs.writeFileSync(f, text); return f; };
  const show = rel => sh(`git show ${DEFAULT_BRANCH}:${rel}`, remote);

  beforeEach(() => {
    originalCwd = process.cwd();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-report-'));
    remote = path.join(tmpRoot, 'data-remote.git');
    fs.mkdirSync(remote);
    sh('git init --bare -b main .', remote);
    const work = path.join(tmpRoot, 'work');
    fs.mkdirSync(work);
    sh('git init -b main .', work);
    sh('git config user.name t && git config user.email t@e.com', work);
    fs.writeFileSync(path.join(work, 'f'), 'x');
    sh('git add f && git commit -m init', work);
    process.chdir(work);
    process.env.DATA_REPO_REMOTE_URL = remote;
  });
  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.DATA_REPO_REMOTE_URL;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('lays files out as <date>/<run>-<attempt>-<repo-slug>.md', () => {
    expect(getReportPath({ date: NOW, runId: '77', attempt: '2', target: 'acme/we.ird' })).toBe('2026-12-22/77-2-acme-we-ird.md');
  });

  it('prefers sent Telegram text, then session result, then nothing', () => {
    const sent = write('sent', 'sent text\n\n');
    const res = write('res.json', JSON.stringify({ is_error: false, result: 'final answer' }));
    expect(resolveReportText({ sentFile: sent, resultFile: res })).toEqual({ text: 'sent text', source: 'telegram' });
    expect(resolveReportText({ sentFile: path.join(tmpRoot, 'none'), resultFile: res })).toEqual({ text: 'final answer', source: 'session-result' });
    const bad = write('bad.json', JSON.stringify({ is_error: true, result: 'boom' }));
    expect(resolveReportText({ sentFile: path.join(tmpRoot, 'none'), resultFile: bad }).source).toBe('none');
    expect(resolveReportText({ sentFile: path.join(tmpRoot, 'none'), resultFile: path.join(tmpRoot, 'nope') }).source).toBe('none');
  });

  it('header carries run, commit, backend/model, times and telegram status', () => {
    const out = buildReport(info({ startedAt: 'S', finishedAt: 'F', runUrl: 'https://x/run/77' }), { text: 'body', source: 'telegram' });
    for (const s of ['https://x/run/77', 'abc123', 'claude', '**started:** S', '**finished:** F', '**telegram sent:** yes', 'body']) expect(out).toContain(s);
  });

  it('pushes the report to a new orphan branch', async () => {
    const sent = write('sent', 'Found a bug');
    const r = await saveAgentReport({ info: info(), sentFile: sent, resultFile: path.join(tmpRoot, 'none'), now: NOW });
    expect(r).toMatchObject({ saved: true, relPath: '2026-12-22/77-1-acme-widgets.md' });
    expect(show(r.relPath)).toContain('Found a bug');
    expect(sh(`git rev-list --max-parents=0 ${DEFAULT_BRANCH}`, remote)).toBe(sh(`git rev-parse ${DEFAULT_BRANCH}`, remote));
  });

  it('writes a stub when the session produced nothing usable', async () => {
    const r = await saveAgentReport({ info: info({ telegramSent: false }), sentFile: path.join(tmpRoot, 'none'), resultFile: path.join(tmpRoot, 'none'), now: NOW });
    const text = show(r.relPath);
    expect(text).toContain('No report');
    expect(text).toContain('**telegram sent:** no');
  });

  it('redacts secrets', async () => {
    const sent = write('sent', 'leak ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    const r = await saveAgentReport({ info: info(), sentFile: sent, resultFile: path.join(tmpRoot, 'none'), now: NOW });
    expect(show(r.relPath)).not.toContain('ghp_abcdef');
  });

  it('appends to the existing branch and retries after a rejected push', async () => {
    await saveAgentReport({ info: info({ runId: '1' }), sentFile: write('s1', 'one'), resultFile: 'none', now: NOW });
    // A pre-receive hook rejecting the first push as non-fast-forward-like.
    const counter = path.join(tmpRoot, 'count');
    const hook = path.join(remote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${counter}" ]; then touch "${counter}"; echo "! [remote rejected] non-fast-forward" >&2; exit 1; fi\n`);
    fs.chmodSync(hook, 0o755);
    const r = await saveAgentReport({ info: info({ runId: '2' }), sentFile: write('s2', 'two'), resultFile: 'none', now: NOW });
    expect(r.saved).toBe(true);
    expect(fs.existsSync(counter)).toBe(true);
    expect(show('2026-12-22/1-1-acme-widgets.md')).toContain('one');
    expect(show('2026-12-22/2-1-acme-widgets.md')).toContain('two');
  });

  it('skips without a runId or remote, never throwing', async () => {
    expect(await saveAgentReport({ info: info({ runId: '' }) })).toEqual({ saved: false });
    delete process.env.DATA_REPO_REMOTE_URL;
    delete process.env.DATA_REPO_TOKEN;
    expect(await saveAgentReport({ info: info() })).toEqual({ saved: false });
  });
});
