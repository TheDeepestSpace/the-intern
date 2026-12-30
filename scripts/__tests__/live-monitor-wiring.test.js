import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { applyToken, verifyToken } from '../refresh-gh-token.js';
import { run as runPostStart } from '../run-devcontainer-poststart.js';

// Issue #415: `handle` gets `id-token: write` for the live monitor, so the
// runner injects ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN into every step. The agent
// (agent user) must never see them, or it could mint OIDC tokens (incl. for
// Anthropic WIF). These checks keep every path into the agent user stripped.

const WORKFLOW = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'dispatcher.yml'), 'utf8');
const OIDC_VARS = ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'];

function jobBody(name) {
  const m = WORKFLOW.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [A-Za-z_-]+:\\n|$)`));
  if (!m) throw new Error(`job ${name} not found`);
  return m[1];
}

describe('dispatcher.yml OIDC scoping', () => {
  it('grants id-token: write on handle only', () => {
    expect(jobBody('handle')).toMatch(/\n    permissions:\n(?: {6}#.*\n| {6}[a-z-]+: \w+\n)*? {6}id-token: write\n/);
    const others = WORKFLOW.replace(jobBody('handle'), '');
    expect(others).not.toMatch(/id-token:\s*write/);
  });

  // The runner re-injects the vars into every script step, so each one has to
  // drop them itself.
  it('unsets OIDC vars at the start of every script step after the agent run', () => {
    const steps = jobBody('handle').split('\n      - name: ');
    const agent = steps.findIndex(s => s.startsWith('Run agent '));
    expect(agent).toBeGreaterThan(-1);
    const later = steps.slice(agent + 1).filter(s => /\n {8}run:/.test(s));
    expect(later.length).toBeGreaterThan(0);
    for (const step of later) {
      expect(step, step.split('\n')[0]).toMatch(
        /\n {8}run: \|\n(?: {10}(?:exec >> "\$LOG_FILE" 2>&1|set \+e)\n)? {10}unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN\n/,
      );
    }
  });

  it('strips both OIDC request vars from every `su` to the agent user', () => {
    // Join `\` continuations so a command's env prefix is checked with its `su`.
    const lines = jobBody('handle').replace(/\\\n\s*/g, ' ').split('\n').filter(l => /\bsu "\$AGENT_USER"/.test(l) && !/^\s*#/.test(l));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) {
      // `env -i` starts from an empty environment.
      if (/\benv -i\b[^|;&]*\bsu "\$AGENT_USER"/.test(line)) continue;
      for (const v of OIDC_VARS) expect(line, line.trim()).toContain(`-u ${v}`);
      // `env -u` must come before `su` on the same command.
      expect(line).toMatch(/\benv\b[^|;&]*\bsu "\$AGENT_USER"/);
    }
  });

  it('starts and stops the live monitor around the agent run', () => {
    const body = jobBody('handle');
    expect(body).toContain('node "$TRUSTED_DIR/scripts/live-monitor.js" &');
    expect(body).toContain('DASHBOARD_INGEST_URL: ${{ vars.DASHBOARD_INGEST_URL }}');
    expect(body).toMatch(/kill "\$MONITOR_PID"/);
  });
});

describe('script-level su calls use an allowlisted env', () => {
  const saved = {};
  afterEach(() => {
    for (const v of OIDC_VARS) {
      if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v];
    }
  });
  const withOidcEnv = () => {
    for (const v of OIDC_VARS) { saved[v] = process.env[v]; process.env[v] = 'oidc-secret'; }
    return { ...process.env };
  };

  it('refresh-gh-token.js', () => {
    const env = { ...withOidcEnv(), TARGET_REPO: 'o/r' };
    const calls = [];
    const exec = (cmd, args, opts) => { calls.push(opts.env); return 'true'; };
    applyToken('tok', { env, exec });
    verifyToken({ env, exec });
    expect(calls).toHaveLength(2);
    for (const e of calls) for (const v of OIDC_VARS) expect(e).not.toHaveProperty(v);
  });

  it('run-devcontainer-poststart.js', () => {
    withOidcEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-wiring-'));
    const file = path.join(dir, 'devcontainer.json');
    fs.writeFileSync(file, JSON.stringify({ postStartCommand: 'true' }));
    const calls = [];
    runPostStart({ targetDir: dir, devcontainerPath: file, execFn: (c, a, o) => { calls.push(o.env); }, log: () => {}, warn: () => {} });
    expect(calls).toHaveLength(1);
    for (const v of OIDC_VARS) expect(calls[0]).not.toHaveProperty(v);
  });
});
