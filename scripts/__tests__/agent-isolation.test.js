// Guard tests for agent-user isolation (issue #421, supersedes #350/#351):
// every workflow that runs an agent or target code must create the isolated
// agent user via setup-agent-isolation.sh (never the old sudo-capable `dev`
// user), run post-agent root scripts from the trusted copy, keep the run log
// out of /tmp, and kill surviving agent processes before secret-holding steps.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import YAML from 'yaml';

const root = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// Every workflow/template with a job that runs an agent (or target code) in a
// container, and the name of that job.
const AGENT_SOURCES = [
  { file: '.github/workflows/dispatcher.yml', job: 'handle' },
  { file: '.github/workflows/specage.yml', job: 'handle' },
  { file: '.github/workflows/telegram-session.yml', job: 'respond' },
  { file: '.github/workflows/security-researcher.yml', job: 'research' },
  { file: '.github/workflows/dead-code-hunter.yml', job: 'research' },
  { file: '.github/workflows/optimizer.yml', job: 'research' },
  { file: '.github/workflows/nightly-crawl.yml', job: 'review' },
  { file: 'scripts/templates/scheduled-llm-session.yml', job: 'research' },
  { file: 'scripts/templates/jobs/nightly-crawl.yml', job: 'review' },
];

const stepText = (step) => [step.name || '', step.run || ''].join('\n');

const firstAgentIdx = (steps) => steps.findIndex((s) => (s.run || '').includes('su "$AGENT_USER"'));

// Problems with how secret-holding steps after the agent are protected: the
// cleanup must come first, and steps that run despite failures must require it.
function cleanupProblems(steps) {
  const kill = steps.findIndex((s) => (s.name || '').includes('Terminate surviving agent-user processes'));
  if (kill === -1 || steps[kill].id !== 'kill_agent' || steps[kill].if !== 'always()') return ['no cleanup step'];
  const problems = [];
  const session = steps.findLastIndex((s) => (s.run || '').includes('su "$AGENT_USER"'));
  steps.slice(session + 1).forEach((step, i) => {
    const index = session + 1 + i;
    const secret = /secrets\.|steps\.[a-z_]*token\.outputs/.test(JSON.stringify(step.env || {}));
    if (secret && index < kill) problems.push(`before cleanup: ${step.name}`);
    if (index > kill && /always\(\)|failure\(\)|cancelled\(\)/.test(step.if || '') &&
        !step.if.includes("steps.kill_agent.outcome == 'success'")) {
      problems.push(`ungated: ${step.name}`);
    }
  });
  return problems;
}

// Root invocations of workspace scripts in text that runs after the agent.
const workspaceInvocations = (text) =>
  [...text.matchAll(/(?<![\w.\/-])(?:node|bash|sh|source|\.) +"?(?:\$\{?GITHUB_WORKSPACE\}?\/)?scripts\/[^\s"]+/g)].map((m) => m[0]);

// Templates carry __PLACEHOLDER__ tokens that are not valid YAML scalars in
// every position (e.g. __WORKFLOW_DISPATCH__ expands to a whole block); make
// them parseable without changing any of the content under test.
const parseable = (src) =>
  src
    .replace(/^__(HEADER|TOKEN)_NOTE__$/gm, '') // expand to comment lines
    .replace(/^ {2}__WORKFLOW_DISPATCH__$/m, '  workflow_dispatch: {}')
    .replace(/__TIMEOUT_MINUTES__/g, '90')
    .replace(/__[A-Z_]+__/g, 'placeholder');

describe('agent user isolation (issue #421)', () => {
  for (const { file, job } of AGENT_SOURCES) {
    describe(file, () => {
      const src = read(file);
      const doc = YAML.parse(parseable(src));
      const agentJob = doc.jobs[job];
      const steps = agentJob.steps;
      const runs = steps.map((s) => s.run || '');
      const all = runs.join('\n');

      it('never grants or re-grants passwordless sudo', () => {
        expect(src).not.toMatch(/NOPASSWD/);
        expect(src).not.toMatch(/usermod[^\n]*sudo/);
      });

      it('never runs anything as the sudo-capable dev user', () => {
        expect(src).not.toMatch(/\bsu dev\b/);
        expect(src).not.toMatch(/\bsu\s+-\s+dev\b/);
        expect(src).not.toMatch(/chown[^\n]*\bdev:dev\b/);
        expect(src).not.toMatch(/useradd[^\n]*\bdev\b/);
        expect(src).not.toMatch(/HOME=.?\/home\/dev/);
      });

      it('declares the isolated agent user and trusted/run dirs at job level', () => {
        expect(agentJob.env.AGENT_USER).toBe('agent');
        expect(agentJob.env.TRUSTED_DIR).toBe('/opt/the-intern/trusted');
        expect(agentJob.env.RUN_DIR).toBe('/opt/the-intern/run');
      });

      it('keeps the run log out of agent-writable /tmp', () => {
        expect(agentJob.env.LOG_FILE).toBeDefined();
        expect(agentJob.env.LOG_FILE.startsWith('/tmp/')).toBe(false);
        expect(src).not.toMatch(/LOG_FILE:=\/tmp\//);
      });

      it('runs setup-agent-isolation.sh before target code and the agent', () => {
        const setupIdx = steps.findIndex((s) => (s.run || '').includes('setup-agent-isolation.sh'));
        expect(setupIdx).toBeGreaterThan(-1);
        const firstAgent = steps.findIndex((s) =>
          (s.run || '').includes('su "$AGENT_USER"') || (s.run || '').includes('run-devcontainer-poststart.js')
        );
        expect(firstAgent).toBeGreaterThan(-1);
        expect(setupIdx).toBeLessThanOrEqual(firstAgent);
      });

      it('starts the background token refresher from the trusted copy', () => {
        if (all.includes('refresh-gh-token.js')) {
          expect(all).toContain('"$TRUSTED_DIR/scripts/refresh-gh-token.js"');
          expect(all).not.toMatch(/GITHUB_WORKSPACE\/scripts\/refresh-gh-token\.js/);
        }
      });

      it('kills surviving agent processes before later secret-holding steps', () => {
        expect(all).toContain('kill-agent-processes.sh');
        expect(cleanupProblems(steps)).toEqual([]);
      });

      it('runs root scripts only from the trusted copy once the agent user has run', () => {
        // After the first step that runs code as the agent user, no root step
        // may execute scripts out of the (conceptually writable) workspace —
        // only $TRUSTED_DIR (kill-agent-processes.sh has an explicit guarded
        // fallback for the setup-never-ran case).
        const firstAgent = firstAgentIdx(steps);
        expect(firstAgent).toBeGreaterThan(-1);

        // Within the agent step itself, everything after the su line.
        const agentRun = steps[firstAgent].run;
        const afterSu = agentRun.slice(agentRun.indexOf('su "$AGENT_USER"'));
        const laterText = [afterSu, ...steps.slice(firstAgent + 1).map(stepText)].join('\n');

        const offenders = workspaceInvocations(laterText);
        expect(offenders).toEqual([]);
      });

      it('writes agent-read run files into root-owned $RUN_DIR, not /tmp', () => {
        // The prompt the agent reads must come from $RUN_DIR.
        expect(all).toMatch(/RUN_DIR[^\n]*prompt\.txt|prompt\.txt[^\n]*RUN_DIR/);
        expect(all).not.toContain('/tmp/prompt.txt');
        expect(all).not.toContain('/tmp/run_as_dev.sh');
        expect(all).not.toContain('/tmp/run_review.sh');
        expect(all).not.toContain('/tmp/the-intern-gh');
      });
    });
  }

  it('the guards catch a reordered cleanup, a dropped gate and a workspace shell script', () => {
    const { steps } = YAML.parse(read('.github/workflows/dispatcher.yml')).jobs.handle;
    const kill = steps.findIndex((s) => s.id === 'kill_agent');
    const reordered = [...steps];
    [reordered[kill], reordered[kill + 1]] = [reordered[kill + 1], reordered[kill]];
    expect(cleanupProblems(reordered)).not.toEqual([]);
    const ungated = steps.map((s) => (s.id === 'backup' ? { ...s, if: 'always()' } : s));
    expect(cleanupProblems(ungated)).toEqual([`ungated: ${steps.find((s) => s.id === 'backup').name}`]);
    expect(workspaceInvocations('bash "$GITHUB_WORKSPACE/scripts/harden-git-checkout.sh" x')).toHaveLength(1);
    expect(workspaceInvocations('. scripts/x.sh')).toHaveLength(1);
    expect(workspaceInvocations('bash "$TRUSTED_DIR/scripts/x.sh"')).toEqual([]);
  });

  it('dispatcher hardens the agent-owned checkout before root git runs in it (workspace backup)', () => {
    const src = read('.github/workflows/dispatcher.yml');
    const backup = src.indexOf('manage-workspace-backup.js" backup');
    const harden = src.indexOf('harden-git-checkout.sh');
    expect(harden).toBeGreaterThan(-1);
    expect(harden).toBeLessThan(backup);
  });

  it('telegram-session hardens tg-state before the root convo.md commit', () => {
    const src = read('.github/workflows/telegram-session.yml');
    const commit = src.indexOf('git add convo.md');
    const harden = src.indexOf('harden-git-checkout.sh');
    expect(harden).toBeGreaterThan(-1);
    expect(harden).toBeLessThan(commit);
  });

  it('setup-agent-isolation.sh fails closed', () => {
    const s = read('scripts/setup-agent-isolation.sh');
    expect(s).toMatch(/sudo -n true/);
    expect(s).toMatch(/exit 1/);
    // Verifies writability of the trusted copy, run dir and runner command
    // files (and their ancestors) as the agent user.
    expect(s).toMatch(/GITHUB_ENV/);
    expect(s).toMatch(/TRUSTED_DIR/);
    expect(s).toMatch(/\[ -w "\$p" \]/);
    // Refuses a uid that owns the workspace or runner files.
    expect(s).toMatch(/is_forbidden/);
    // Restores the sticky bit on /tmp and verifies it.
    expect(s).toMatch(/chmod 1777 \/tmp/);
    expect(s).toMatch(/\[ -k \/tmp \]/);
  });

  describe('harden-git-checkout.sh', () => {
    // Runs the real script; only chown (root-only) is stubbed out.
    const harden = (prepare) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harden-'));
      const dir = path.join(tmp, 'co');
      const env = { ...process.env, PATH: `${tmp}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null' };
      const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
      fs.writeFileSync(path.join(tmp, 'chown'), '#!/bin/sh\n', { mode: 0o755 });
      fs.mkdirSync(dir);
      git('init', '-q', '-b', 'main');
      const marker = path.join(tmp, 'pwned');
      const monitor = path.join(tmp, 'monitor');
      fs.writeFileSync(monitor, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
      prepare({ dir, git, monitor });
      const run = () => execFileSync('bash', [path.join(root, 'scripts/harden-git-checkout.sh'), dir], { env, stdio: 'pipe' });
      return { dir, git, run, marker };
    };

    it('keeps a safe origin and upstream, drops executable config', () => {
      const t = harden(({ git, monitor }) => {
        git('config', 'core.fsmonitor', monitor);
        git('config', 'remote.origin.url', 'https://github.com/a/b');
        git('config', 'branch.main.remote', 'origin');
        git('config', 'branch.main.merge', 'refs/heads/main');
      });
      t.run();
      expect(t.git('config', '--get', 'remote.origin.url').trim()).toBe('https://github.com/a/b');
      expect(t.git('config', '--get', 'branch.main.merge').trim()).toBe('refs/heads/main');
      t.git('status');
      expect(fs.existsSync(t.marker)).toBe(false);
    });

    it('does not let preserved values inject config', () => {
      for (const key of ['remote.origin.url', 'branch.main.merge']) {
        const t = harden(({ git, monitor }) => {
          const prefix = key === 'remote.origin.url' ? 'https://github.com/a/b' : 'refs/heads/main';
          git('config', 'branch.main.remote', 'origin');
          git('config', key, `${prefix}\n[core]\nfsmonitor = ${monitor}`);
        });
        t.run();
        t.git('status');
        expect(fs.existsSync(t.marker)).toBe(false);
      }
    });

    it('rejects commondir indirection', () => {
      const t = harden(({ dir }) => fs.writeFileSync(path.join(dir, '.git/commondir'), '../evil\n'));
      expect(t.run).toThrow();
    });

    it('stops git from running a nested repo\'s config', () => {
      const t = harden(({ dir, git, monitor }) => {
        const sub = ['-C', path.join(dir, 'sub')];
        git('init', '-q', 'sub');
        git(...sub, '-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-q', '--allow-empty', '-m', 'i');
        git('add', 'sub');
        git(...sub, 'config', 'core.fsmonitor', monitor);
      });
      t.run();
      t.git('status');
      t.git('add', '-A');
      expect(fs.existsSync(t.marker)).toBe(false);
    });
  });

  it('kill-agent-processes.sh fails when processes survive', () => {
    const s = read('scripts/kill-agent-processes.sh');
    expect(s).toMatch(/KILL/);
    expect(s).toMatch(/exit 1/);
  });

  it('the dev image keeps the sticky bit on /tmp', () => {
    const s = read('Dockerfile');
    expect(s).toMatch(/chmod 1777 \/tmp/);
    expect(s).not.toMatch(/chmod -R 777[^\n]*\/tmp/);
  });

  it('helper scripts honor AGENT_USER instead of hardcoding dev', () => {
    expect(read('scripts/refresh-gh-token.js')).toMatch(/env\.AGENT_USER/);
    expect(read('scripts/run-devcontainer-poststart.js')).toMatch(/AGENT_USER/);
    expect(read('scripts/manage-claude-log.js')).toMatch(/AGENT_USER/);
    expect(read('scripts/manage-workspace-backup.js')).toMatch(/AGENT_USER/);
  });

  it('CI runs the real-container isolation check', () => {
    const ci = read('.github/workflows/ci.yaml');
    expect(ci).toContain('agent-isolation-check');
    expect(ci).toContain('setup-agent-isolation.sh');
  });
});
