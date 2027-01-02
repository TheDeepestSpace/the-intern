import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  BRANCH_NAME, getRunDir, trimEntry, trimTranscript, collectTranscripts, saveClaudeLog, pruneClaudeLogs,
} from '../manage-claude-log.js';

const sh = (cmd, cwd) => execSync(cmd, { cwd, encoding: 'utf8', env: process.env, maxBuffer: 32 * 1024 * 1024 }).trim();
const NOW = new Date('2026-12-22T12:00:00Z');
const GHP = `ghp_${'a'.repeat(36)}`;

describe('manage-claude-log', () => {
  let cwd, tmp, home, remote;
  beforeEach(() => {
    cwd = process.cwd();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-log-test-'));
    remote = path.join(tmp, 'data.git');
    fs.mkdirSync(remote);
    sh('git init --bare -b main .', remote);
    const work = path.join(tmp, 'work');
    fs.mkdirSync(work);
    sh('git init -b main . && git config user.name t && git config user.email t@e.com', work);
    fs.writeFileSync(path.join(work, 'a'), 'x');
    sh('git add a && git commit -m i', work);
    process.chdir(work);
    process.env.DATA_REPO_REMOTE_URL = remote;
    home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, '.claude/projects/-w-proj/sess1/subagents'), { recursive: true });
  });
  afterEach(() => {
    process.chdir(cwd);
    delete process.env.DATA_REPO_REMOTE_URL;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lays out paths by date/target/issue/run', () => {
    expect(getRunDir({ date: NOW, target: 'TheDeepestSpace/x', issue: '5', runId: '9', attempt: '2' }))
      .toBe('2026-12-22/TheDeepestSpace-x/5/9-2');
    expect(getRunDir({ date: NOW, target: 'a/b', runId: '9' })).toBe('2026-12-22/a-b/no-issue/9-1');
  });

  it('truncates tool results but keeps tool_use inputs, usage and model', () => {
    const big = 'z'.repeat(50_000);
    const result = trimEntry({ type: 'user', toolUseResult: { stdout: big }, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: big }] } });
    expect(result.message.content[0].content.length).toBeLessThan(5000);
    expect(result.toolUseResult.stdout.length).toBeLessThan(5000);
    const asst = trimEntry({ type: 'assistant', message: { model: 'm', usage: { input_tokens: 3, cache_read_input_tokens: 4 }, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
    expect(asst.message.model).toBe('m');
    expect(asst.message.usage.cache_read_input_tokens).toBe(4);
    expect(asst.message.content[0]).toEqual({ type: 'tool_use', name: 'Bash', input: { command: 'ls' } });
  });

  it('redacts tokens and env secret values, tolerates bad lines', () => {
    const line = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: `out ${GHP} and hunter2hunter2` }] } });
    const out = trimTranscript(`${line}\nnot json ${GHP}\n`, { MY_SECRET: 'hunter2hunter2' });
    expect(out).not.toContain(GHP);
    expect(out).not.toContain('hunter2hunter2');
    expect(out.trim().split('\n')).toHaveLength(2);
  });

  it('caps file size with a marker', () => {
    const line = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(100) } });
    const out = trimTranscript(Array(50).fill(line).join('\n'), {}, 1000);
    expect(out).toContain('trimmed-marker');
  });

  it('collects main and subagent transcripts', () => {
    const base = path.join(home, '.claude/projects/-w-proj');
    fs.writeFileSync(path.join(base, 'sess1.jsonl'), '{}\n');
    fs.writeFileSync(path.join(base, 'sess1/subagents/agent-a.jsonl'), '{}\n');
    expect(collectTranscripts({ homeDir: home }).map(f => f.rel).sort())
      .toEqual(['sess1.jsonl', 'sess1/subagents/agent-a.jsonl']);
    expect(collectTranscripts({ homeDir: path.join(tmp, 'nope') })).toEqual([]);
  });

  it('pushes gzipped transcripts, then prunes old days', async () => {
    const base = path.join(home, '.claude/projects/-w-proj');
    fs.writeFileSync(path.join(base, 'sess1.jsonl'), `${JSON.stringify({ type: 'user', message: { content: GHP } })}\n`);
    fs.writeFileSync(path.join(base, 'sess1/subagents/agent-a.jsonl'), '{"type":"assistant"}\n');
    await saveClaudeLog({ info: { runId: '9', attempt: '1', target: 'o/r', issue: '5' }, env: {}, now: new Date('2026-12-01T00:00:00Z'), homeDir: home });
    await saveClaudeLog({ info: { runId: '10', attempt: '1', target: 'o/r', issue: '5' }, env: {}, now: NOW, homeDir: home });
    const files = sh(`git ls-tree -r --name-only ${BRANCH_NAME}`, remote).split('\n');
    expect(files).toContain('2026-12-22/o-r/5/10-1/sess1.jsonl.gz');
    expect(files).toContain('2026-12-22/o-r/5/10-1/sess1/subagents/agent-a.jsonl.gz');
    const gz = execSync(`git show ${BRANCH_NAME}:2026-12-22/o-r/5/10-1/sess1.jsonl.gz`, { cwd: remote, maxBuffer: 1e7 });
    const text = zlib.gunzipSync(gz).toString();
    expect(text).not.toContain(GHP);

    const res = await pruneClaudeLogs({ now: NOW });
    expect(res.deleted).toEqual(['2026-12-01']);
    const after = sh(`git ls-tree -r --name-only ${BRANCH_NAME}`, remote);
    expect(after).not.toContain('2026-12-01');
    expect(after).toContain('2026-12-22');
  });

  it('is a no-op without transcripts and never throws without a remote', async () => {
    await saveClaudeLog({ info: { runId: '1' }, env: {}, homeDir: path.join(tmp, 'none') });
    fs.writeFileSync(path.join(home, '.claude/projects/-w-proj/s.jsonl'), '{}\n');
    delete process.env.DATA_REPO_REMOTE_URL;
    delete process.env.DATA_REPO_TOKEN;
    await expect(saveClaudeLog({ info: { runId: '1' }, env: {}, homeDir: home })).resolves.toBeUndefined();
  });
});
