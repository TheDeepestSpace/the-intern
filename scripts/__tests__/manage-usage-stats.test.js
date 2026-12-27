import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { resolveCodexModel } from '../build-model-flag.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  extractClaudeUsage, extractCodexUsage, extractClaudeModel, extractCodexModel, migrateDefaultRows, recordRun, renderSection, updateReadme, pushStats, saveUsageStats, START, END,
} from '../manage-usage-stats.js';

const sh = (cmd, cwd) => execSync(cmd, { cwd, encoding: 'utf8' }).trim();

describe('extraction', () => {
  it('reads claude cost and usage', () => {
    const u = extractClaudeUsage(JSON.stringify({ total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 } }));
    expect(u).toMatchObject({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreationTokens: 40, costUsd: 0.5, estimated: false });
  });
  it('returns null for junk', () => {
    expect(extractClaudeUsage('not json')).toBeNull();
    expect(extractCodexUsage('nothing', 'gpt-5')).toBeNull();
  });
  it('sums codex turns and estimates cost', () => {
    const log = [
      'noise',
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000000, cached_input_tokens: 400000, output_tokens: 100000 } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } }),
    ].join('\n');
    const u = extractCodexUsage(log, 'gpt-5-codex');
    expect(u).toMatchObject({ inputTokens: 600000, cacheReadTokens: 400000, outputTokens: 100000, estimated: true });
    expect(u.costUsd).toBeCloseTo(0.6 * 1.25 + 0.4 * 0.125 + 0.1 * 10, 5);
  });
});

describe('aggregation and rendering', () => {
  it('accumulates per backend, model and day', () => {
    let s = {};
    const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, costUsd: 1.5, estimated: false };
    s = recordRun(s, { backend: 'claude', model: 'm', date: '2026-01-01', usage });
    s = recordRun(s, { backend: 'claude', model: 'm', date: '2026-01-01', usage: null, failed: true });
    expect(s.backends.claude).toMatchObject({ runs: 2, failures: 1, inputTokens: 1, costUsd: 1.5 });
    expect(s.days['2026-01-01'].claude.runs).toBe(2);
    expect(renderSection(s)).toContain('| claude | 2 | 1 |');
  });
  it('replaces only the marked README section', () => {
    const sec = `${START}\nnew\n${END}`;
    expect(updateReadme(`head\n${START}\nold\n${END}\ntail\n`, sec)).toBe(`head\n${sec}\ntail\n`);
    expect(updateReadme('head\n', sec)).toBe(`head\n\n${sec}\n`);
    expect(updateReadme('', sec)).toContain(sec);
  });
});

describe('pushStats', () => {
  let tmp, remote, home, oldHome;
  beforeAll(() => {
    oldHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-home-'));
    process.env.HOME = home;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
    remote = path.join(tmp, 'data.git');
    sh(`git init --bare -b main ${remote}`);
    const seed = path.join(tmp, 'seed');
    sh(`git init -b main ${seed}`);
    sh('git config user.name t && git config user.email t@e.com', seed);
    fs.writeFileSync(path.join(seed, 'README.md'), '# data\n\nkeep me\n');
    sh('git add . && git commit -m init && git push ' + remote + ' main', seed);
  });
  afterAll(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('commits stats and README section, preserving the rest, across runs', async () => {
    const usage = { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1, estimated: false };
    await pushStats(s => recordRun(s, { backend: 'claude', model: 'm', date: '2026-01-01', usage }), { remoteUrl: remote });
    await pushStats(s => recordRun(s, { backend: 'claude', model: 'm', date: '2026-01-01', usage }), { remoteUrl: remote });
    const stats = JSON.parse(sh('git show main:usage-stats.json', remote));
    expect(stats.backends.claude.runs).toBe(2);
    const readme = sh('git show main:README.md', remote);
    expect(readme).toContain('keep me');
    expect(readme.split(START).length).toBe(2);
  });

  it('saveUsageStats never throws on a bad remote', async () => {
    await expect(saveUsageStats({ env: { USAGE_BACKEND: 'claude', RESULT_FILE: '/nonexistent' }, remoteUrl: '/nonexistent/x.git' })).resolves.toBeUndefined();
  });
});

describe('resolved models', () => {
  it('picks the highest-cost claude model from modelUsage', () => {
    const r = { modelUsage: { 'claude-haiku-5-5': { costUSD: 0.1 }, 'claude-sonnet-5-5': { costUSD: 1 } } };
    expect(extractClaudeModel(r)).toBe('claude-sonnet-5-5');
    expect(extractClaudeModel({})).toBeNull();
  });
  it('reads the codex event model', () => {
    expect(extractCodexModel('x\n' + JSON.stringify({ msg: { model: 'gpt-6.3-astra' } }))).toBe('gpt-6.3-astra');
    expect(extractCodexModel('{}')).toBeNull();
  });
  it('migrates default rows idempotently', () => {
    const t = { runs: 2, failures: 0, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1, estimated: true };
    const st = () => ({ models: { 'codex/default': { ...t }, 'codex/gpt-5.6-sol': { ...t }, 'claude/default': { ...t } } });
    const a = migrateDefaultRows(st());
    expect(a.models['codex/gpt-5.6-sol'].runs).toBe(4);
    expect(a.models['claude/default (pre-fix)'].runs).toBe(2);
    expect(a.models['codex/default']).toBeUndefined();
    expect(migrateDefaultRows(JSON.parse(JSON.stringify(a)))).toEqual(a);
  });
  it('records codex default as gpt-5.6-sol', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'));
    const f = path.join(dir, 'e.jsonl');
    fs.writeFileSync(f, JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }));
    expect(resolveCodexModel('default')).toBe('gpt-5.6-sol');
    expect(resolveCodexModel('gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(extractCodexUsage(fs.readFileSync(f, 'utf8'), 'gpt-5.6-sol').estimated).toBe(true);
  });
});

describe('saveUsageStats explicit claude model', () => {
  it('keeps the requested model and does not throw with multi-model results', async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'res-')), 'result.json');
    fs.writeFileSync(f, JSON.stringify({ total_cost_usd: 1, modelUsage: { a: { costUSD: 0.9 }, b: { costUSD: 0.1 } } }));
    await expect(saveUsageStats({ env: { USAGE_BACKEND: 'claude', USAGE_MODEL: 'b', RESULT_FILE: f }, remoteUrl: '/nonexistent/x.git' })).resolves.toBeUndefined();
  });
});
