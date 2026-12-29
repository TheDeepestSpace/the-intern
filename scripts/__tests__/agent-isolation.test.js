// Guard tests for agent-user isolation (issue #421, supersedes #350/#351):
// every workflow that runs an agent or target code must create the isolated
// agent user via setup-agent-isolation.sh (never the old sudo-capable `dev`
// user), run post-agent root scripts from the trusted copy, keep the run log
// out of /tmp, and kill surviving agent processes before secret-holding steps.
import fs from 'node:fs';
import path from 'node:path';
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
  { file: '.github/workflows/nightly-crawl.yml', job: 'review' },
  { file: 'scripts/templates/scheduled-llm-session.yml', job: 'research' },
  { file: 'scripts/templates/jobs/nightly-crawl.yml', job: 'review' },
];

const stepText = (step) => [step.name || '', step.run || ''].join('\n');

// Templates carry __PLACEHOLDER__ tokens that are not valid YAML scalars in
// every position (e.g. __WORKFLOW_DISPATCH__ expands to a whole block); make
// them parseable without changing any of the content under test.
const parseable = (src) =>
  src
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
        const terminate = steps.find((s) => (s.name || '').includes('Terminate surviving agent-user processes'));
        expect(terminate).toBeDefined();
        expect(terminate.if).toBe('always()');
      });

      it('runs root scripts only from the trusted copy once the agent user has run', () => {
        // After the first step that runs code as the agent user, no root step
        // may execute scripts out of the (conceptually writable) workspace —
        // only $TRUSTED_DIR (kill-agent-processes.sh has an explicit guarded
        // fallback for the setup-never-ran case).
        const firstAgent = steps.findIndex((s) => (s.run || '').includes('su "$AGENT_USER"'));
        expect(firstAgent).toBeGreaterThan(-1);

        // Within the agent step itself, everything after the su line.
        const agentRun = steps[firstAgent].run;
        const afterSu = agentRun.slice(agentRun.indexOf('su "$AGENT_USER"'));
        const laterText = [afterSu, ...steps.slice(firstAgent + 1).map(stepText)].join('\n');

        const offenders = [...laterText.matchAll(/node +"?\$GITHUB_WORKSPACE\/scripts\/[^\s"]+/g)]
          .map((m) => m[0])
          .concat([...laterText.matchAll(/node +scripts\/[^\s"]+/g)].map((m) => m[0]));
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

  it('harden-git-checkout.sh neutralizes config and hooks', () => {
    const s = read('scripts/harden-git-checkout.sh');
    expect(s).toMatch(/hooks/);
    expect(s).toMatch(/config/);
    expect(s).toMatch(/symlink/);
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
