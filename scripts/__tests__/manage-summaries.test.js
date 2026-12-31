import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { fetchBackend, fetchSummary, fetchLatestSummary, resolveBackend, saveSummary } from '../manage-summaries.js';

// These tests run real git against scratch repos in a tmpdir rather than mocking
// git, per the issue: the bugs this module has actually had (dubious-ownership,
// duplicate-push race) only show up against a real git binary.
//
// the-intern-data is simulated by a local bare repo pointed to via
// DATA_REPO_REMOTE_URL, the same test/manual escape hatch the module itself
// uses to bypass DATA_REPO_TOKEN-based auth.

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

describe('manage-summaries', () => {
  let originalHome;
  let originalCwd;
  let originalDataRepoToken;
  let tmpRoot;
  let fakeHome;
  let dataRemoteDir;

  beforeAll(() => {
    // git config --global --add safe.directory writes to $HOME/.gitconfig; point
    // HOME at a throwaway dir so these tests never touch the real user's config.
    originalHome = process.env.HOME;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'manage-summaries-home-'));
    process.env.HOME = fakeHome;
  });

  afterAll(() => {
    process.env.HOME = originalHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    originalCwd = process.cwd();
    originalDataRepoToken = process.env.DATA_REPO_TOKEN;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manage-summaries-'));
    dataRemoteDir = path.join(tmpRoot, 'data-remote.git');
    initBareRemote(dataRemoteDir);
    process.env.DATA_REPO_REMOTE_URL = dataRemoteDir;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.exitCode = 0;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_OUTPUT;
    delete process.env.DATA_REPO_REMOTE_URL;
    if (originalDataRepoToken === undefined) delete process.env.DATA_REPO_TOKEN;
    else process.env.DATA_REPO_TOKEN = originalDataRepoToken;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function newWorkDir(name) {
    const dir = path.join(tmpRoot, name);
    initWorkRepo(dir);
    return dir;
  }

  describe('resolveBackend', () => {
    it('prefers an explicit backend over a persisted backend', () => {
      expect(resolveBackend('codex', true, 'claude')).toBe('codex');
    });

    it('uses the persisted backend when the trigger is implicit', () => {
      expect(resolveBackend('claude', false, 'codex')).toBe('codex');
    });

    it('defaults unsupported or missing choices to claude', () => {
      expect(resolveBackend('unsupported', true, 'codex')).toBe('claude');
      expect(resolveBackend('claude', false, '')).toBe('claude');
    });
  });

  describe('fetchSummary', () => {
    it('returns an empty string and does not throw when no summary branch exists', async () => {
      const work = newWorkDir('work-fetch-empty');
      process.chdir(work);

      const result = await fetchSummary('acme/widgets', '7');

      expect(result).toBe('');
    });

    it('returns "" without touching git when targetRepo or issueNumber is missing', async () => {
      const work = newWorkDir('work-fetch-missing');
      process.chdir(work);

      expect(await fetchSummary('', '7')).toBe('');
      expect(await fetchSummary('acme/widgets', '')).toBe('');
    });

    it('round-trips a saved summary back out via fetch', async () => {
      const saver = newWorkDir('work-save');
      process.chdir(saver);
      await saveSummary('acme/widgets', '7', 'the original prompt', 'the execution result', 'codex');
      expect(process.exitCode).toBe(0);

      const fetcher = newWorkDir('work-fetch');
      process.chdir(fetcher);
      const result = await fetchSummary('acme/widgets', '7');

      expect(result).toContain('the original prompt');
      expect(result).toContain('the execution result');
      expect(result).toContain('acme/widgets');
      expect(result).toContain('#7');
      expect(result).toContain('**Backend**: codex');
      expect(await fetchBackend('acme/widgets', '7')).toBe('codex');
    });

    it('writes the summary to a file instead of GITHUB_OUTPUT (issue #226)', async () => {
      const saver = newWorkDir('work-save-out');
      process.chdir(saver);
      await saveSummary('acme/widgets', '9', 'prompt', 'result');

      const fetcher = newWorkDir('work-fetch-out');
      process.chdir(fetcher);
      const outputFile = path.join(tmpRoot, 'gh-output');
      fs.writeFileSync(outputFile, '');
      process.env.GITHUB_OUTPUT = outputFile;
      const summaryFile = path.join(tmpRoot, 'prior_summary.txt');

      await fetchSummary('acme/widgets', '9', summaryFile);

      expect(fs.readFileSync(outputFile, 'utf8')).toBe('');
      expect(fs.readFileSync(summaryFile, 'utf8')).toContain('result');
    });

    it('does not write a summary file when there is no prior summary', async () => {
      const work = newWorkDir('work-fetch-no-summary');
      process.chdir(work);
      const summaryFile = path.join(tmpRoot, 'no-prior-summary.txt');

      await fetchSummary('acme/widgets', '999', summaryFile);

      expect(fs.existsSync(summaryFile)).toBe(false);
    });

    it('writes the persisted backend to GITHUB_OUTPUT', async () => {
      const saver = newWorkDir('work-save-backend-out');
      process.chdir(saver);
      await saveSummary('acme/widgets', '10', 'prompt', 'result', 'codex');

      const fetcher = newWorkDir('work-fetch-backend-out');
      process.chdir(fetcher);
      const outputFile = path.join(tmpRoot, 'backend-output');
      fs.writeFileSync(outputFile, '');
      process.env.GITHUB_OUTPUT = outputFile;

      expect(await fetchBackend('acme/widgets', '10')).toBe('codex');
      expect(fs.readFileSync(outputFile, 'utf8')).toContain('backend=codex\n');
    });

    it('returns the backend from the most recent summary', async () => {
      const saver = newWorkDir('work-save-latest-backend');
      process.chdir(saver);
      await saveSummary('acme/widgets', '14', 'first prompt', 'first result', 'codex');
      await saveSummary('acme/widgets', '14', 'second prompt', 'second result', 'claude');

      const fetcher = newWorkDir('work-fetch-latest-backend');
      process.chdir(fetcher);

      expect(await fetchBackend('acme/widgets', '14')).toBe('claude');
    });

    it('records the effective fallback for an unsupported backend', async () => {
      const saver = newWorkDir('work-save-invalid-backend');
      process.chdir(saver);
      await saveSummary('acme/widgets', '12', 'prompt', 'result', 'unsupported');

      const fetcher = newWorkDir('work-fetch-invalid-backend');
      process.chdir(fetcher);

      // saveSummary records the actual fallback backend, never an unusable value.
      expect(await fetchBackend('acme/widgets', '12')).toBe('claude');
    });

    it('sanitizes non-alphanumeric characters in the repo name into the branch/dir slug', async () => {
      const saver = newWorkDir('work-save-slug');
      process.chdir(saver);
      await saveSummary('acme/weird.repo!name', '3', 'p', 'r');

      const branches = sh('git ls-remote --heads .', dataRemoteDir);
      expect(branches).toContain('refs/heads/summaries/acme-weird-repo-name/3');
    });
  });

  describe('saveSummary', () => {
    it('does nothing when targetRepo or issueNumber is missing', async () => {
      const work = newWorkDir('work-save-missing');
      process.chdir(work);

      await saveSummary('', '7', 'p', 'r');
      await saveSummary('acme/widgets', '', 'p', 'r');

      const branches = sh('git ls-remote --heads .', dataRemoteDir);
      expect(branches).not.toContain('summaries/');
    });

    it('refuses to save when the issue number is not a positive integer', async () => {
      const work = newWorkDir('work-save-invalid-issue');
      process.chdir(work);

      await saveSummary('acme/widgets', 'not-a-number', 'p', 'r');

      expect(process.exitCode).toBe(1);
      const branches = sh('git ls-remote --heads .', dataRemoteDir);
      expect(branches).not.toContain('summaries/');
    });

    it('refuses "0" as an issue number', async () => {
      const work = newWorkDir('work-save-zero-issue');
      process.chdir(work);

      await saveSummary('acme/widgets', '0', 'p', 'r');

      expect(process.exitCode).toBe(1);
    });

    it('fails when the-intern-data remote cannot be resolved (no override, no DATA_REPO_TOKEN)', async () => {
      delete process.env.DATA_REPO_REMOTE_URL;
      delete process.env.DATA_REPO_TOKEN;

      const work = newWorkDir('work-save-no-remote');
      process.chdir(work);

      await saveSummary('acme/widgets', '11', 'p', 'r');

      expect(process.exitCode).toBe(1);
      const branches = sh('git ls-remote --heads .', dataRemoteDir);
      expect(branches).not.toContain('summaries/');
    });

    it('retries and succeeds when a concurrent job already pushed the branch first (regression for #49)', async () => {
      // Simulate two concurrent jobs (e.g. a fetch-then-save race) that both start
      // from a checkout with no local knowledge of the summaries branch, and both
      // call saveSummary for the same issue. The second one's initial orphan-branch
      // push must be rejected as non-fast-forward, then succeed after retrying.
      const workA = newWorkDir('work-race-a');
      const workB = newWorkDir('work-race-b');

      process.chdir(workA);
      await saveSummary('acme/widgets', '42', 'prompt A', 'result A');
      expect(process.exitCode).toBe(0);

      process.chdir(workB);
      await saveSummary('acme/widgets', '42', 'prompt B', 'result B');
      expect(process.exitCode).toBe(0);

      // The remote branch must contain both summaries, not just the second writer's,
      // proving the retry rebuilt on top of A's commit instead of clobbering it.
      const files = sh('git ls-tree -r --name-only summaries/acme-widgets/42', dataRemoteDir);
      const mdFiles = files.split('\n').filter(f => f.endsWith('.md'));
      expect(mdFiles).toHaveLength(2);

      const log = sh('git log --oneline summaries/acme-widgets/42', dataRemoteDir);
      expect(log.split('\n')).toHaveLength(2);

      const fetcher = newWorkDir('work-race-fetch');
      process.chdir(fetcher);
      const latest = await fetchSummary('acme/widgets', '42');
      expect(latest).toContain('result B');
    });

    it('never mutates the caller\'s checkout: files, branch and index stay intact (regression for #359)', async () => {
      // The dispatcher runs `manage-summaries.js save` at the workspace root —
      // the agent-infra checkout whose scripts/ the later "Upload run log"
      // step still needs. An in-place `checkout --orphan` + `git rm -rf .`
      // used to delete every tracked file there, so manage-run-log.js was
      // gone (MODULE_NOT_FOUND) by the time that step ran.
      const work = newWorkDir('work-save-untouched');
      process.chdir(work);

      await saveSummary('acme/widgets', '21', 'first prompt', 'first result');
      expect(process.exitCode).toBe(0);
      // A second save from the same checkout also exercises the retry path
      // (non-fast-forward against the branch the first save pushed).
      await saveSummary('acme/widgets', '21', 'second prompt', 'second result');
      expect(process.exitCode).toBe(0);

      expect(sh('git rev-parse --abbrev-ref HEAD', work)).toBe('main');
      expect(fs.existsSync(path.join(work, 'README.md'))).toBe(true);
      expect(fs.existsSync(path.join(work, 'summaries'))).toBe(false);
      expect(sh('git status --porcelain', work)).toBe('');
      // No stray worktree or local summaries branch left behind either.
      expect(sh('git worktree list', work).split('\n')).toHaveLength(1);
      expect(sh('git branch --list "summaries/*"', work)).toBe('');
    });

    it('leaves the checkout intact when the branch was already fetched locally (dispatcher fetch-then-save order)', async () => {
      // The dispatcher's "Fetch prior session summary context" step creates the
      // local summaries branch before "Commit session summary" runs, which used
      // to make the save take the plain `git checkout <branch>` path — swapping
      // the workspace tree out just as destructively as the orphan path.
      const seeder = newWorkDir('work-save-seed');
      process.chdir(seeder);
      await saveSummary('acme/widgets', '22', 'seed prompt', 'seed result');
      expect(process.exitCode).toBe(0);

      const work = newWorkDir('work-fetch-then-save');
      process.chdir(work);
      expect(await fetchSummary('acme/widgets', '22')).toContain('seed result');
      await saveSummary('acme/widgets', '22', 'second prompt', 'second result');
      expect(process.exitCode).toBe(0);

      expect(sh('git rev-parse --abbrev-ref HEAD', work)).toBe('main');
      expect(fs.existsSync(path.join(work, 'README.md'))).toBe(true);
      expect(fs.existsSync(path.join(work, 'summaries'))).toBe(false);
      expect(sh('git status --porcelain', work)).toBe('');

      const files = sh('git ls-tree -r --name-only summaries/acme-widgets/22', dataRemoteDir);
      expect(files.split('\n').filter(f => f.endsWith('.md'))).toHaveLength(2);
    });

    it('surfaces a genuine push failure (not non-fast-forward) instead of retrying forever', async () => {
      const work = newWorkDir('work-save-bad-remote');
      process.chdir(work);
      // Point the-intern-data remote at a path with no git repo at all so the
      // push fails for a reason unrelated to the retry-worthy non-fast-forward case.
      process.env.DATA_REPO_REMOTE_URL = '/nonexistent/path/to/nowhere.git';

      await saveSummary('acme/widgets', '13', 'p', 'r');

      expect(process.exitCode).toBe(1);
    });
  });

  describe('fetchLatestSummary', () => {
    it('returns "" when the-intern-data is unreachable', async () => {
      process.env.DATA_REPO_REMOTE_URL = '/nonexistent/path/to/the-intern-data.git';

      const work = newWorkDir('work-unreachable-fetch');
      process.chdir(work);
      const { content } = await fetchLatestSummary('acme/widgets', '24');

      expect(content).toBe('');
    });
  });
});
