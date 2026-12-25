import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  entryFromEnv, startRun, endRun, reconcile, actionsIsLive, renderSection, updateReadme, pushStatus, updateRunStatus, START, END, MAX_AGE_MS,
} from '../manage-run-status.js';

const sh = (cmd, cwd) => execSync(cmd, { cwd, encoding: 'utf8' }).trim();
const NOW = new Date('2026-01-01T12:00:00Z');
const env = { RUN_STATUS_TARGET: 'o/r', RUN_STATUS_ISSUE: '7', RUN_STATUS_EVENT: 'merge_conflict', RUN_STATUS_AGENT: 'fixer', RUN_STATUS_BACKEND: 'claude', RUN_STATUS_MODEL: 'm', GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'x/infra' };

describe('state and rendering', () => {
  it('adds and removes runs', () => {
    let s = startRun({}, 'a', entryFromEnv(env, NOW));
    expect(s.runs.a).toMatchObject({ target: 'o/r', issue: '7', runUrl: 'https://github.com/x/infra/actions/runs/99' });
    s = endRun(s, 'a');
    expect(s.runs).toEqual({});
  });
  it('renders table, empty state and elapsed', () => {
    const s = startRun({}, 'a', entryFromEnv(env, new Date('2026-01-01T11:30:00Z')));
    const out = renderSection(s, { now: NOW });
    expect(out).toContain('[o/r#7](https://github.com/o/r/issues/7)');
    expect(out).toContain('| merge_conflict | fixer | claude/m |');
    expect(out).toContain('| 30m |');
    expect(renderSection({}, { now: NOW })).toContain('No runs in flight.');
  });
  it('replaces only the marked section', () => {
    const sec = `${START}\nnew\n${END}`;
    expect(updateReadme(`head\n${START}\nold\n${END}\ntail\n`, sec)).toBe(`head\n${sec}\ntail\n`);
  });
});

describe('reconcile', () => {
  const mk = (startedAt) => ({ startedAt, runId: '1' });
  it('drops completed runs, keeps live and the current one', async () => {
    const s = { runs: { dead: mk(NOW.toISOString()), live: mk(NOW.toISOString()), cur: mk(NOW.toISOString()) } };
    const out = await reconcile(s, { now: NOW, keep: ['cur'], isLive: async e => e === s.runs.live });
    expect(Object.keys(out.runs).sort()).toEqual(['cur', 'live']);
  });
  it('falls back to age when status is unknown', async () => {
    const old = new Date(NOW - MAX_AGE_MS - 1000).toISOString();
    const s = { runs: { old: mk(old), fresh: mk(NOW.toISOString()) } };
    const out = await reconcile(s, { now: NOW, isLive: async () => { throw new Error('api down'); } });
    expect(Object.keys(out.runs)).toEqual(['fresh']);
  });
  it('actionsIsLive maps API responses', async () => {
    const e = { runRepo: 'x/y', runId: '1' };
    const f = (status, body) => async () => ({ status, ok: status < 400, json: async () => body });
    expect(await actionsIsLive('t', f(200, { status: 'in_progress' }))(e)).toBe(true);
    expect(await actionsIsLive('t', f(200, { status: 'completed' }))(e)).toBe(false);
    expect(await actionsIsLive('t', f(404, {}))(e)).toBe(false);
    expect(await actionsIsLive('t', f(500, {}))(e)).toBeNull();
    expect(await actionsIsLive('', f(200, {}))(e)).toBeNull();
  });
});

describe('pushStatus', () => {
  let tmp, remote, home, oldHome;
  beforeAll(() => {
    oldHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-home-'));
    process.env.HOME = home;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-'));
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

  it('start shows the run, end removes it, README preserved', async () => {
    const isLive = async () => true;
    await updateRunStatus('start', { env, now: NOW, remoteUrl: remote, isLive });
    let readme = sh('git show main:README.md', remote);
    expect(readme).toContain('keep me');
    expect(readme).toContain('o/r#7');
    await updateRunStatus('end', { env, now: NOW, remoteUrl: remote, isLive });
    readme = sh('git show main:README.md', remote);
    expect(readme).not.toContain('o/r#7');
    expect(readme).toContain('No runs in flight.');
    expect(readme.split(START).length).toBe(2);
  });

  it('reconciles away dead runs of other dispatches on update', async () => {
    await updateRunStatus('start', { env: { ...env, GITHUB_RUN_ID: '1' }, now: NOW, remoteUrl: remote, isLive: async () => true });
    await updateRunStatus('start', { env: { ...env, GITHUB_RUN_ID: '2' }, now: NOW, remoteUrl: remote, isLive: async e => e.runId !== '1' });
    const st = JSON.parse(sh('git show main:run-status.json', remote));
    expect(Object.keys(st.runs)).toEqual(['2-1']);
  });

  it('retries on push race', async () => {
    const other = path.join(tmp, 'other');
    sh(`git clone -q ${remote} ${other}`);
    sh('git config user.name t && git config user.email t@e.com', other);
    let raced = false;
    await pushStatus(async (s) => {
      if (!raced) {
        raced = true;
        fs.writeFileSync(path.join(other, 'racer.txt'), 'x');
        sh('git add . && git commit -qm race && git push -q origin main', other);
      }
      return startRun(s, 'race', entryFromEnv(env, NOW));
    }, { remoteUrl: remote, now: () => NOW });
    expect(sh('git show main:racer.txt', remote)).toBe('x');
    expect(JSON.parse(sh('git show main:run-status.json', remote)).runs.race).toBeTruthy();
  });

  it('never throws on a bad remote or command', async () => {
    await expect(updateRunStatus('start', { env, remoteUrl: '/nonexistent/x.git' })).resolves.toBeUndefined();
    await expect(updateRunStatus('bogus', { env })).resolves.toBeUndefined();
  });
});
