import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

// Structural checks on dispatcher.yml/telegram-session.yml (issue #224): every
// `run:` step in the agent-executing job must redirect its own stdout/stderr
// into the shared per-run log file instead of streaming to the public Actions
// log, the claude backend must no longer `tee` its transcript to the console,
// and the upload-on-failure step must only fire when the job actually failed.
// No YAML parser dependency is available in this repo, so job/step boundaries
// are located with plain indentation-aware string splitting rather than a
// real parse — workflow YAML here consistently uses 2-space-per-level
// indentation (jobs: -> 2sp job name -> 4sp steps: -> 6sp "- name:" -> 8sp
// step keys), which is what these regexes rely on.

const WORKFLOWS_DIR = path.join(__dirname, '..', '..', '.github', 'workflows');

function readWorkflow(file) {
  return fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
}

function extractJobBody(yamlText, jobName) {
  const re = new RegExp(`\\n  ${jobName}:\\n([\\s\\S]*?)(?=\\n  [A-Za-z_-]+:\\n|$)`);
  const m = yamlText.match(re);
  if (!m) throw new Error(`job "${jobName}" not found`);
  return m[1];
}

function extractSteps(jobBody) {
  return jobBody
    .split(/\n(?=      - name: )/)
    .filter(chunk => chunk.trim().startsWith('- name:'))
    .map(chunk => {
      const nameMatch = chunk.match(/^ {6}- name: (.+)$/m);
      return { name: nameMatch ? nameMatch[1].trim() : null, chunk };
    });
}

// Steps that only use `uses:` (a pinned action, not a shell script) have no
// stdout to silence — this repo's own agent-infra checkout step is the only
// one of those in either target job.
function stepsWithRunBlocks(steps) {
  return steps.filter(s => /\n {8}run: /.test(s.chunk));
}

describe.each([
  { file: 'dispatcher.yml', job: 'handle', label: 'dispatcher.yml handle job' },
  { file: 'specage.yml', job: 'handle', label: 'specage.yml handle job' },
  { file: 'telegram-session.yml', job: 'respond', label: 'telegram-session.yml respond job' },
  { file: 'security-researcher.yml', job: 'research', label: 'security-researcher.yml research job' },
  { file: 'dead-code-hunter.yml', job: 'research', label: 'dead-code-hunter.yml research job' },
])('$label', ({ file, job }) => {
  const yamlText = readWorkflow(file);
  const jobBody = extractJobBody(yamlText, job);
  const steps = extractSteps(jobBody);
  const runSteps = stepsWithRunBlocks(steps);

  it('has at least one run: step to check (sanity check on the extraction itself)', () => {
    expect(runSteps.length).toBeGreaterThan(5);
  });

  it('gives every run: step a multi-line `run: |` block, not a bare one-liner', () => {
    const oneLiners = runSteps.filter(s => /\n {8}run: [^|\n]/.test(s.chunk));
    expect(oneLiners.map(s => s.name)).toEqual([]);
  });

  // The upload and save-report steps are exempt: it intentionally surfaces its own exit
  // code and redacted stderr in the public log (issue #354) and is covered by
  // its own describe block below.
  it('makes `exec >> "$LOG_FILE" 2>&1` the first line of every run: step, so nothing streams to the public log', () => {
    const missing = runSteps.filter(s => {
      if (/^(Upload run log|Save report)/.test(s.name)) return false;
      const firstLineMatch = s.chunk.match(/\n {8}run: \|\n *\n?( *)(.+)/) || s.chunk.match(/\n {8}run: \|\n( *)(.+)/);
      const firstLine = firstLineMatch ? firstLineMatch[2] : null;
      return firstLine !== 'exec >> "$LOG_FILE" 2>&1';
    });
    expect(missing.map(s => s.name)).toEqual([]);
  });

  it('never pipes the claude CLI invocation through `tee`', () => {
    const claudeInvocations = jobBody.match(/^.*claude -p.*$/gm) || [];
    expect(claudeInvocations.length).toBeGreaterThan(0);
    for (const line of claudeInvocations) {
      expect(line).not.toMatch(/\|\s*tee\b/);
    }
  });

  it('redirects the claude CLI invocation straight to result.json, matching the codex branch\'s own plain redirect', () => {
    const claudeInvocations = jobBody.match(/^.*claude -p.*$/gm) || [];
    for (const line of claudeInvocations) {
      expect(line).toMatch(/>\s*(\/tmp\/)?result\.json 2>&1/);
    }
  });

  it('declares LOG_FILE once at job level rather than per-step', () => {
    const jobLevelEnvMatch = yamlText.match(new RegExp(`\\n  ${job}:\\n[\\s\\S]*?\\n {4}env:\\n([\\s\\S]*?)\\n {4}steps:`));
    expect(jobLevelEnvMatch).not.toBeNull();
    // Root-owned location, deliberately NOT under agent-writable /tmp (issue #421).
    expect(jobLevelEnvMatch[1]).toMatch(/LOG_FILE: \/var\/log\/the-intern-run\.log/);
  });

  // issue #226: the runner auto-echoes a step's resolved `env:` mapping as a
  // plaintext key/value dump before that step's script ever runs — a second,
  // unrelated leak channel that `exec >> "$LOG_FILE" 2>&1` (checked above)
  // has no effect on, since it's step setup rather than script stdout/stderr.
  // clean_text/clean_prompt/the prior summary are raw Telegram/issue/comment
  // content, so none of them may ever be the value of a step-level `env:`
  // key — they must instead reach a step's script via a file an earlier step
  // wrote, read with `cat` inside the script body.
  it('never gives a step-level `env:` key a value derived from clean_text/clean_prompt/prior-summary content', () => {
    const CONTENT_BEARING_OUTPUT = /\.outputs\.(clean_text|clean_prompt|summary)\b/;
    const offenders = steps.filter(s => {
      const envBlockMatch = s.chunk.match(/\n {8}env:\n((?: {10}.*\n?)*)/);
      return envBlockMatch ? CONTENT_BEARING_OUTPUT.test(envBlockMatch[1]) : false;
    });
    expect(offenders.map(s => s.name)).toEqual([]);
  });
});

// The "Upload run log" step across every job that writes a $LOG_FILE,
// including the scheduled-session template that new workflows are stamped
// from. Contract (issues #224/#335/#354): push the accumulated log to
// the-intern-data, never fail the job doing so, and surface the step's own
// exit code and (redacted) stderr in the public Actions log — while the log
// content itself stays out of the public log, artifacts and step summaries.
describe.each([
  { file: 'dispatcher.yml', job: 'handle', stepName: 'Upload run log', gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/ },
  { file: 'specage.yml', job: 'handle', stepName: 'Upload run log', gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/ },
  { file: 'telegram-session.yml', job: 'respond', stepName: 'Upload run log', gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/ },
  { file: 'nightly-crawl.yml', job: 'review', stepName: 'Upload run log', gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/ },
  { file: 'security-researcher.yml', job: 'research', stepName: 'Upload run log', gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/ },
  { file: 'dead-code-hunter.yml', job: 'research', stepName: 'Upload run log', gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/ },
  {
    file: path.join('..', '..', 'scripts', 'templates', 'scheduled-llm-session.yml'),
    label: 'scripts/templates/scheduled-llm-session.yml',
    job: 'research',
    stepName: 'Upload run log',
    gate: /\n {8}if: always\(\) && steps\.kill_agent\.outcome == 'success'\n/,
  },
])('$file upload run log step', ({ file, job, stepName, gate }) => {
  const yamlText = fs.readFileSync(path.resolve(WORKFLOWS_DIR, file), 'utf8');
  const uploadStep = extractSteps(extractJobBody(yamlText, job)).find(s => s.name === stepName);

  it(`has a "${stepName}" step with continue-on-error`, () => {
    expect(uploadStep).toBeTruthy();
    expect(uploadStep.chunk).toMatch(gate);
    expect(uploadStep.chunk).toMatch(/continue-on-error: true/);
  });

  it('runs manage-run-log.js authenticated via DATA_REPO_TOKEN', () => {
    expect(uploadStep.chunk).toMatch(/manage-run-log\.js/);
    expect(uploadStep.chunk).toMatch(/DATA_REPO_TOKEN: \$\{\{ secrets\.DATA_REPO_TOKEN \}\}/);
  });

  // issue #354: an exit-1-in-0.08s failure of this step used to be invisible
  // (its output went into $LOG_FILE — the very file it then failed to push)
  // and marked the step failed. The step must disarm errexit, default
  // LOG_FILE, keep node's stdout in the private log, and always exit 0.
  it('never fails: disarms errexit, defaults LOG_FILE and ends with exit 0', () => {
    expect(uploadStep.chunk).toMatch(/\n {8}run: \|\n {10}set \+e\n/);
    expect(uploadStep.chunk).toMatch(/\$\{LOG_FILE:=\/var\/log\/the-intern-run\.log\}/);
    expect(uploadStep.chunk).toMatch(/\n {10}exit 0\n/);
  });

  it('surfaces a non-zero exit code of manage-run-log.js as a public ::warning::', () => {
    expect(uploadStep.chunk).toMatch(/node "\$LOGGER" >> "\$LOG_FILE" 2> "\$STDERR_FILE"/);
    expect(uploadStep.chunk).toMatch(/CODE=\$\?/);
    expect(uploadStep.chunk).toMatch(/::warning::manage-run-log\.js exited with code \$CODE/);
  });

  it('echoes the captured stderr through credential redaction, never the log file itself', () => {
    // sed strips URL userinfo (x-access-token:<token>@) and GitHub token shapes
    // before stderr reaches the public log.
    expect(uploadStep.chunk).toMatch(/sed -E/);
    expect(uploadStep.chunk).toMatch(/:\/\/\*\*\*@/);
    expect(uploadStep.chunk).toMatch(/gh\[pousr\]_\|github_pat_/);
    expect(uploadStep.chunk).toMatch(/"\$STDERR_FILE"\n/);
    // The accumulated log must still never reach the public log, an artifact
    // or a step summary (issue #335).
    expect(uploadStep.chunk).not.toMatch(/upload-artifact|GITHUB_STEP_SUMMARY|\bcat\b[^\n]*LOG_FILE/);
  });
});
