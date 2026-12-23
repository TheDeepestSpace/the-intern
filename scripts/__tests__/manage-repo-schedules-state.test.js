import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { readState, updateState, BRANCH_NAME, FILE_NAME } from '../manage-repo-schedules-state.js';

// Same real-git-against-scratch-repos approach as manage-pending-retries.test.js:
// the-intern-data is a local bare repo reached via DATA_REPO_REMOTE_URL.

function sh(cmd, cwd) {
  return execSync(cmd, { cwd, encoding: 'utf8', env: process.env }).trim();
}

function initBareRemote(dir) {
  fs.mkdirSync(dir, { recursive: true });
  sh('git init --bare -b main .', dir);
}

function initWorkRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  sh('git init -b main .', dir);
  sh('git config user.name "test"', dir);
  sh('git config user.email "test@example.com"', dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# scratch repo\n');
  sh('git add README.md', dir);
  sh('git commit -m "initial commit"', dir);
}

const NOW = Date.parse('2026-11-01T04:30:00Z');

describe('manage-repo-schedules-state', () => {
  let originalHome;
  let originalCwd;
  let tmpRoot;
  let fakeHome;
  let dataRemoteDir;
  let workDir;

  beforeAll(() => {
    originalHome = process.env.HOME;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-schedules-home-'));
    process.env.HOME = fakeHome;
  });

  afterAll(() => {
    process.env.HOME = originalHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    originalCwd = process.cwd();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-schedules-'));
    dataRemoteDir = path.join(tmpRoot, 'data-remote.git');
    initBareRemote(dataRemoteDir);
    process.env.DATA_REPO_REMOTE_URL = dataRemoteDir;
    workDir = path.join(tmpRoot, 'work');
    initWorkRepo(workDir);
    process.chdir(workDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.DATA_REPO_REMOTE_URL;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('reads an empty state before the branch exists', async () => {
    expect(await readState()).toEqual({});
  });

  it('creates an orphan branch holding only the state file and round-trips', async () => {
    const entry = { lastFire: NOW, firedAt: NOW, outcome: 'dispatched' };
    await updateState(() => ({ state: { 'o/r#job': entry } }));
    expect(BRANCH_NAME).toBe('repo-schedules');
    expect(sh(`git ls-tree -r --name-only ${BRANCH_NAME}`, dataRemoteDir)).toBe(FILE_NAME);
    expect(sh(`git rev-list --max-parents=0 ${BRANCH_NAME}`, dataRemoteDir)).toBe(sh(`git rev-parse ${BRANCH_NAME}~0`, dataRemoteDir));
    expect(await readState()).toEqual({ 'o/r#job': entry });
    await updateState((s) => ({ state: { ...s, 'o/r#job': { ...s['o/r#job'], outcome: 'missed' } }, seen: 1 }));
    expect((await readState())['o/r#job'].outcome).toBe('missed');
  });

  it('refuses a corrupt state file instead of overwriting it', async () => {
    await updateState(() => ({ state: { a: 1 } }));
    const clone = path.join(tmpRoot, 'clone');
    sh(`git clone -q ${dataRemoteDir} clone`, tmpRoot);
    sh(`git checkout -q ${BRANCH_NAME}`, clone);
    fs.writeFileSync(path.join(clone, FILE_NAME), '{nope');
    sh('git -c user.name=t -c user.email=t@e commit -qam bad', clone);
    sh(`git push -q origin ${BRANCH_NAME}`, clone);
    await expect(updateState(() => ({ state: {} }))).rejects.toThrow(/not valid JSON/);
  });
});
