// Isolation tests for privileged reads of agent-written files: every root
// step must reject anything that is not a plain regular file reached without
// symlinks, and the workflows must not read such files any other way.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import YAML from 'yaml';
import {
  readAgentFile, readAgentFileIfExists, readAgentFileTail, isAgentRegularFile, UnsafeAgentFileError,
} from '../lib/agent-file.js';
import { readResultText } from '../handle-agent-outcome.js';
import { readSessionResult, redactSummaryText } from '../manage-summaries.js';
import { resolveReportText, infoFromEnv } from '../save-agent-report.js';
import { collectTranscriptFiles } from '../manage-workspace-backup.js';
import { rebuildDispatch } from '../pending-retries-store.js';
import { main as pollMain } from '../poll-pending-retries.js';

const root = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const SECRET = 'root-only-content-0123456789';

let dir;
let secretFile;

beforeEach(() => {
  // realpath: the helper rejects symlinked parents, and a platform's tmpdir
  // may itself sit behind one.
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-file-')));
  secretFile = path.join(dir, 'secret');
  fs.writeFileSync(secretFile, SECRET);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// Each maker plants a non-regular (or indirect) file at `p`.
const NON_REGULAR = {
  symlink: (p) => fs.symlinkSync(secretFile, p),
  'dangling symlink': (p) => fs.symlinkSync(path.join(dir, 'nowhere'), p),
  'symlink to /proc/self/environ': (p) => fs.symlinkSync('/proc/self/environ', p),
  'symlink to /dev/zero': (p) => fs.symlinkSync('/dev/zero', p),
  FIFO: (p) => { execFileSync('mkfifo', [p]); },
  directory: (p) => fs.mkdirSync(p),
  'hard link': (p) => fs.linkSync(secretFile, p),
  'file behind a symlinked parent directory': (p) => {
    const real = `${p}.real`;
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'f'), SECRET);
    fs.symlinkSync(real, `${p}.link`);
    return path.join(`${p}.link`, 'f');
  },
};

function plant(kind, name = 'planted') {
  const p = path.join(dir, name);
  const planted = NON_REGULAR[kind](p);
  return typeof planted === 'string' ? planted : p;
}

describe('lib/agent-file.js', () => {
  it('reads a plain regular file', () => {
    const p = path.join(dir, 'ok.json');
    fs.writeFileSync(p, '{"a":1}');
    expect(readAgentFile(p)).toBe('{"a":1}');
    expect(readAgentFile(p, { encoding: null })).toEqual(Buffer.from('{"a":1}'));
    expect(readAgentFileIfExists(p)).toBe('{"a":1}');
    expect(isAgentRegularFile(p)).toBe(true);
  });

  it('reports a missing file as ENOENT / null, not as unsafe', () => {
    const p = path.join(dir, 'missing');
    expect(() => readAgentFile(p)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(readAgentFileIfExists(p)).toBeNull();
    expect(readAgentFileIfExists('')).toBeNull();
    expect(isAgentRegularFile(p)).toBe(false);
  });

  for (const kind of Object.keys(NON_REGULAR)) {
    it(`rejects a ${kind} without blocking`, () => {
      const p = plant(kind);
      expect(() => readAgentFile(p)).toThrow(UnsafeAgentFileError);
      expect(() => readAgentFileIfExists(p)).toThrow(UnsafeAgentFileError);
      expect(() => readAgentFileTail(p, 1024)).toThrow(UnsafeAgentFileError);
      expect(isAgentRegularFile(p)).toBe(false);
    });
  }

  it('enforces the size cap while reading', () => {
    const p = path.join(dir, 'big');
    fs.writeFileSync(p, 'x'.repeat(5000));
    expect(() => readAgentFile(p, { maxBytes: 4096 })).toThrow(/larger than 4096 bytes/);
    expect(readAgentFile(p, { maxBytes: 5000 })).toHaveLength(5000);
  });

  it('reads only a bounded tail', () => {
    const p = path.join(dir, 'log');
    fs.writeFileSync(p, `${'a'.repeat(100)}\nlast line`);
    expect(readAgentFileTail(p, 9)).toEqual({ truncated: true, data: 'last line' });
    expect(readAgentFileTail(p, 1 << 20).truncated).toBe(false);
  });

  it('never leaks the content of a rejected file in its error', () => {
    for (const kind of ['symlink', 'hard link']) {
      let message = '';
      try { readAgentFile(plant(kind, `leak-${kind.replace(' ', '-')}`)); } catch (err) { message = err.message; }
      expect(message).toMatch(/refusing to read/);
      expect(message).not.toContain(SECRET);
    }
  });
});

describe('read-agent-file.js CLI (workflow shell steps)', () => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/read-agent-file.js'), ...args], { encoding: 'utf8', timeout: 10_000 });

  it('prints a regular file and exits 0', () => {
    const p = path.join(dir, 'result.json');
    fs.writeFileSync(p, '{"result":"hi","is_error":false}');
    const r = cli(p);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('{"result":"hi","is_error":false}');
    expect(cli('--exists', p).status).toBe(0);
  });

  for (const kind of Object.keys(NON_REGULAR)) {
    it(`prints nothing and exits 1 for a ${kind}`, () => {
      const p = plant(kind);
      const r = cli(p);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).not.toContain(SECRET);
      expect(cli('--exists', p).status).toBe(1);
    });
  }

  it('exits 1 for a missing file and 2 without a path', () => {
    expect(cli(path.join(dir, 'missing')).status).toBe(1);
    expect(cli('--exists', path.join(dir, 'missing')).status).toBe(1);
    expect(cli().status).toBe(2);
  });
});

describe('root-run readers reject non-regular agent files', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const kinds = ['symlink', 'FIFO', 'directory', 'hard link', 'file behind a symlinked parent directory'];

  for (const kind of kinds) {
    it(`session result (${kind}): handle-agent-outcome treats it as a failed session`, () => {
      expect(readResultText(plant(kind))).toEqual({ isError: true, text: '' });
    });

    it(`session result (${kind}): manage-summaries saves nothing from it`, () => {
      expect(readSessionResult(plant(kind))).toBe('');
    });

    it(`review findings (${kind}): post-review reports no usable findings`, async () => {
      const { post } = await import('../post-review.js');
      const calls = [];
      const gh = async (p, o) => { calls.push({ p, o }); return p.includes('/files') ? [] : {}; };
      await post({ TARGET_REPO: 'a/b', ISSUE_NUMBER: '1', HEAD_SHA: 'abc', ROUND: '1', MAX_ROUNDS: '3', FINDINGS_FILE: plant(kind) }, { gh });
      expect(JSON.stringify(calls)).not.toContain(SECRET);
    });

    it(`agent actions (${kind}): execute-actions refuses the queue`, async () => {
      const { execute, readQueued } = await import('../execute-actions.js');
      const p = plant(kind);
      expect(() => readQueued(p)).toThrow(/refusing to read/);
      const mint = vi.fn();
      await expect(execute({ AGENT_ACTIONS_FILE: p }, { mint })).rejects.toThrow(/refusing to read/);
      expect(mint).not.toHaveBeenCalled();
    });

    it(`report inputs (${kind}): save-agent-report uses neither file`, () => {
      const p = plant(kind);
      expect(resolveReportText({ sentFile: p, resultFile: p })).toEqual({ text: '', source: 'none' });
      expect(infoFromEnv({ TELEGRAM_SENT_SENTINEL_PATH: p }).telegramSent).toBe(false);
    });

    it(`crawl result (${kind}): record-verdict records an error without the content`, async () => {
      const { recordVerdict } = await import('../nightly-crawl.js');
      const out = recordVerdict({ RESULT_FILE: plant(kind), VERDICT_FILE: path.join(dir, 'verdict.json'), REPO: 'a/b', PR_NUMBER: '3' });
      expect(out.verdict).toBe('error');
      expect(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8')).not.toContain(SECRET);
    });

    it(`codex auth (${kind}): rotate-codex-auth refuses to persist it`, async () => {
      const { persist } = await import('../rotate-codex-auth.js');
      const home = path.join(dir, 'codex-home');
      fs.mkdirSync(home);
      NON_REGULAR[kind === 'file behind a symlinked parent directory' ? 'symlink' : kind](path.join(home, 'auth.json'));
      const prev = { home: process.env.CODEX_HOME, code: process.exitCode };
      process.env.CODEX_HOME = home;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
      try {
        await persist();
        expect(process.exitCode).toBe(1);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        process.exitCode = prev.code;
        if (prev.home === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev.home;
      }
    });
  }

  it('workspace backup skips a non-regular codex event log and unsafe transcripts', async () => {
    const home = path.join(dir, 'home');
    const project = path.join(home, '.claude', 'projects', 'p');
    fs.mkdirSync(project, { recursive: true });
    fs.symlinkSync(secretFile, path.join(project, 'session.jsonl'));
    const files = collectTranscriptFiles({ homeDir: home, codexEventsFile: plant('symlink', 'codex-events.jsonl') });
    expect(files).toEqual([]);
  });

  it('workspace backup ignores a baseline sha file that is not a plain object id', async () => {
    const src = read('scripts/manage-workspace-backup.js');
    // The agent-written baseline never reaches a shell string.
    expect(src).not.toMatch(/runGit\(`cat-file -t \$\{sha\}`/);
    expect(src).toMatch(/\^\[0-9a-f\]\{40\}/);
  });

  it('devcontainer.json committed as a symlink is not followed', async () => {
    const { run } = await import('../run-devcontainer-poststart.js');
    fs.mkdirSync(path.join(dir, '.devcontainer'));
    fs.writeFileSync(secretFile, '{"postStartCommand":"touch /tmp/should-not-run"}');
    fs.symlinkSync(secretFile, path.join(dir, '.devcontainer', 'devcontainer.json'));
    const execFn = vi.fn();
    const result = run({ targetDir: dir, execFn, log: () => {}, warn: () => {} });
    expect(result.ran).toBe(false);
    expect(execFn).not.toHaveBeenCalled();
  });
});

describe('summaries and verdicts mask token values', () => {
  it('redacts known env token values and token-shaped strings from summary text', () => {
    const env = { DATA_REPO_TOKEN: 'data-repo-credential-value' };
    const text = 'used data-repo-credential-value and ghs_abcdefghijklmnopqrstuvwxyz0123456789 and sk-ant-oat01-abcdefghijklmnop';
    const out = redactSummaryText(text, env);
    expect(out).not.toContain('data-repo-credential-value');
    expect(out).not.toContain('ghs_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(out).not.toContain('sk-ant-oat01-abcdefghijklmnop');
    expect(redactSummaryText('plain summary text', env)).toBe('plain summary text');
  });

  it('record-verdict masks step credentials and bounds agent-written text', async () => {
    const { recordVerdict } = await import('../nightly-crawl.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const resultFile = path.join(dir, 'result.json');
    const verdict = {
      verdict: 'suspicious',
      reasons: ['token is oauth-credential-value-123', 'r'.repeat(5000), ...Array.from({ length: 30 }, (_, i) => `reason ${i}`)],
      summary: `see ghs_abcdefghijklmnopqrstuvwxyz0123456789 ${'s'.repeat(5000)}`,
    };
    fs.writeFileSync(resultFile, JSON.stringify({ result: JSON.stringify(verdict), is_error: false }));
    const out = recordVerdict({
      RESULT_FILE: resultFile, VERDICT_FILE: path.join(dir, 'v.json'), REPO: 'a/b', PR_NUMBER: '3',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-credential-value-123',
    });
    vi.restoreAllMocks();
    expect(out.verdict).toBe('suspicious');
    const written = fs.readFileSync(path.join(dir, 'v.json'), 'utf8');
    expect(written).not.toContain('oauth-credential-value-123');
    expect(written).not.toContain('ghs_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(out.reasons.length).toBeLessThanOrEqual(10);
    expect(Math.max(...out.reasons.map((r) => r.length))).toBeLessThanOrEqual(300);
    expect(out.summary.length).toBeLessThanOrEqual(500);
  });
});

describe('retry poller rebuilds dispatches from an allowlist', () => {
  const entry = (dispatch, extra = {}) => ({ key: 'dispatcher:acme/widgets#1', source: 'dispatcher', dispatch, ...extra });

  it('pins the ref and keeps only declared inputs for dispatcher.yml', () => {
    const out = rebuildDispatch(entry({
      type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'attacker-branch',
      inputs: { target_repo: 'acme/widgets', pr_number: 7, extra: 'x', __proto__: { polluted: 'y' } },
    }), { ref: 'main' });
    expect(out).toEqual({ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: { target_repo: 'acme/widgets', pr_number: '7' } });
  });

  it.each([
    ['another workflow', { type: 'workflow_dispatch', workflow: 'deploy-worker.yml', ref: 'main', inputs: {} }],
    ['a workflow path', { type: 'workflow_dispatch', workflow: '../../actions/secrets', ref: 'main', inputs: {} }],
    ['an inherited workflow name', { type: 'workflow_dispatch', workflow: 'constructor', ref: 'main', inputs: {} }],
    ['non-object inputs', { type: 'workflow_dispatch', workflow: 'dispatcher.yml', inputs: 'x' }],
    ['a nested input', { type: 'workflow_dispatch', workflow: 'dispatcher.yml', inputs: { dispatch: { a: 1 } } }],
    ['an unknown event type', { type: 'repository_dispatch', eventType: 'deploy', clientPayload: {} }],
    ['a non-object payload', { type: 'repository_dispatch', eventType: 'issue_comment', clientPayload: 'x' }],
    ['an oversized payload', { type: 'repository_dispatch', eventType: 'issue_comment', clientPayload: { raw: 'x'.repeat(70000) } }],
    ['a telegram event on a dispatcher entry', { type: 'repository_dispatch', eventType: 'telegram_message', clientPayload: { chat_id: 1 } }],
    ['an unknown type', { type: 'bogus' }],
    ['no dispatch', undefined],
  ])('rejects %s', (_name, dispatch) => {
    expect(() => rebuildDispatch(entry(dispatch))).toThrow(expect.objectContaining({ invalidDispatch: true }));
  });

  it('keeps a repository_dispatch payload for an allowed event as a fresh copy', () => {
    const clientPayload = { raw: { issue: { number: 1 } } };
    const out = rebuildDispatch(entry({ type: 'repository_dispatch', eventType: 'issue_comment', clientPayload, extra: 1 }));
    expect(out).toEqual({ type: 'repository_dispatch', eventType: 'issue_comment', clientPayload });
    expect(out.clientPayload).not.toBe(clientPayload);
  });

  it('only re-fires a telegram entry to its own chat', () => {
    const tg = (chat) => ({ key: 'telegram:42', source: 'telegram', chatId: '42', dispatch: { type: 'repository_dispatch', eventType: 'telegram_message', clientPayload: { chat_id: chat } } });
    expect(rebuildDispatch(tg(42)).clientPayload).toEqual({ chat_id: 42 });
    expect(() => rebuildDispatch(tg(43))).toThrow(/chat does not match/);
  });

  it('the poller fires the rebuilt payload, never the stored one, and drops rejected entries', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const due = (key, dispatch) => ({ key, source: 'dispatcher', retryCount: 0, maxRetries: 3, retryAfter: new Date(Date.now() - 1000).toISOString(), dispatch });
    let entries = [
      due('dispatcher:a/b#1', { type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'evil', inputs: { target_repo: 'a/b', smuggled: '1' } }),
      due('dispatcher:a/b#2', { type: 'workflow_dispatch', workflow: 'deploy-worker.yml', ref: 'main', inputs: {} }),
    ];
    const updateEntries = (mutate) => { const { entries: next, ...rest } = mutate(entries); entries = next; return rest; };
    const fired = [];
    const notifyAdmin = vi.fn();
    await pollMain({
      env: { GH_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', RETRY_DISPATCH_REF: 'main' },
      readEntries: () => entries, updateEntries, notifyAdmin,
      fireDispatch: async (d) => { fired.push(d); return { ok: true }; },
    });
    vi.restoreAllMocks();
    expect(fired).toEqual([{ type: 'workflow_dispatch', workflow: 'dispatcher.yml', ref: 'main', inputs: { target_repo: 'a/b' } }]);
    expect(entries.map((e) => e.key)).toEqual(['dispatcher:a/b#1']);
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin.mock.calls[0][0]).toMatch(/unsupported dispatch type or payload/);
  });
});

describe('workflow guards', () => {
  const WORKFLOWS = [
    '.github/workflows/dispatcher.yml',
    '.github/workflows/specage.yml',
    '.github/workflows/telegram-session.yml',
    '.github/workflows/security-researcher.yml',
    '.github/workflows/dead-code-hunter.yml',
    '.github/workflows/optimizer.yml',
    '.github/workflows/nightly-crawl.yml',
    'scripts/templates/scheduled-llm-session.yml',
    'scripts/templates/jobs/nightly-crawl.yml',
  ];
  // Agent-writable files root steps consume after the session.
  const AGENT_FILES = String.raw`(?:\/tmp\/(?:result\.json|telegram-sent|review-findings\.json|agent-actions\.jsonl|codex-events\.jsonl|codex-final\.txt)|(?<![\w./-])result\.json)`;
  const DIRECT_READ = new RegExp(String.raw`(?:\b(?:cat|jq|head|tail|grep|sed|awk|source|cp)\b[^\n|;]*\s|\[\s+!?\s*-[a-z]\s+|<\s*)${AGENT_FILES}`);

  // Shell lines that run as root: everything outside `su "$AGENT_USER" -c '…'` blocks
  // and outside the node -e generators that write the agent's own scripts.
  function rootShellLines(run) {
    const lines = [];
    let inAgentBlock = false;
    let inNodeBlock = false;
    for (const line of run.split('\n')) {
      if (inAgentBlock) { if (/^\s*'\s*$/.test(line)) inAgentBlock = false; continue; }
      if (inNodeBlock) { if (/^\s*'\s*$/.test(line)) inNodeBlock = false; continue; }
      if (/su "\$AGENT_USER" -c '\s*$/.test(line)) { inAgentBlock = true; continue; }
      if (/node -e '\s*$/.test(line)) { inNodeBlock = true; continue; }
      if (/^\s*#/.test(line)) continue;
      lines.push(line);
    }
    return lines;
  }

  for (const file of WORKFLOWS) {
    it(`${file}: root shell never reads an agent-written file directly`, () => {
      const src = read(file)
        .replace(/^ {2}__WORKFLOW_DISPATCH__$/m, '  workflow_dispatch: {}')
        .replace(/__TIMEOUT_MINUTES__/g, '90')
        .replace(/^__[A-Z_]+__$/gm, '') // whole-line comment blocks
        .replace(/__[A-Z_]+__/g, 'placeholder');
      const doc = YAML.parse(src);
      const offenders = [];
      for (const job of Object.values(doc.jobs)) {
        for (const step of job.steps || []) {
          for (const line of rootShellLines(step.run || '')) {
            if (DIRECT_READ.test(line) && !line.includes('read-agent-file.js')) offenders.push(`${step.name}: ${line.trim()}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    });
  }

  it('the guard itself catches a direct read', () => {
    for (const bad of [
      'IS_ERROR="$(jq -r .is_error /tmp/result.json)"',
      'if [ ! -f /tmp/telegram-sent ]; then',
      'cat /tmp/agent-actions.jsonl',
      'jq -r .result result.json',
    ]) expect(DIRECT_READ.test(bad)).toBe(true);
    expect(DIRECT_READ.test('RESULT_FILE=/tmp/result.json node "$TRUSTED_DIR/scripts/handle-agent-outcome.js"')).toBe(false);
  });

  it('dispatcher applies the workspace backup as the agent user, after isolation and before target code', () => {
    const steps = YAML.parse(read('.github/workflows/dispatcher.yml')).jobs.handle.steps;
    const idx = (name) => steps.findIndex((s) => (s.name || '').includes(name));
    const restore = idx('Restore prior workspace backup');
    expect(restore).toBeGreaterThan(idx('Set up agent user isolation'));
    expect(restore).toBeLessThan(idx('Run devcontainer postStartCommand'));
    expect(steps[restore].env.RESTORE_AS_USER).toBe('${{ env.AGENT_USER }}');
    expect(steps[restore].run).toContain('"$TRUSTED_DIR/scripts/manage-workspace-backup.js" restore');
    expect(read('scripts/manage-workspace-backup.js')).toMatch(/Refusing to apply an agent-authored workspace backup as root/);
  });

  it('the restore applies patches through su as one quoted command with a minimal environment', async () => {
    const { applyPatchGit } = await import('../manage-workspace-backup.js');
    const execFn = vi.fn(() => '');
    applyPatchGit(['-c', "user.name=it's", 'am', '--3way'], 'PATCH', 'agent', { cwd: '/work', execFn });
    const [cmd, args, opts] = execFn.mock.calls[0];
    expect(cmd).toBe('su');
    expect(args).toEqual(['agent', '-s', '/bin/bash', '-c', "exec git '-c' 'user.name=it'\\''s' 'am' '--3way'"]);
    expect(opts.cwd).toBe('/work');
    expect(opts.input).toBe('PATCH');
    expect(Object.keys(opts.env).sort()).toEqual(['HOME', 'PATH']);
    expect(() => applyPatchGit(['am'], '', 'agent; id', { execFn })).toThrow(/invalid RESTORE_AS_USER/);
  });

  it('scheduled sessions keep root-written run metadata out of /tmp', () => {
    for (const file of ['scripts/templates/scheduled-llm-session.yml', '.github/workflows/security-researcher.yml', '.github/workflows/dead-code-hunter.yml']) {
      expect(read(file)).not.toMatch(/\/tmp\/session-(started|commit)/);
    }
  });

  it('the poller workflow pins re-fires to the default branch', () => {
    for (const file of ['scripts/templates/jobs/poll-pending-retries.yml', '.github/workflows/usage-limit-poller.yml']) {
      expect(read(file)).toContain('RETRY_DISPATCH_REF: ${{ github.event.repository.default_branch }}');
    }
  });

  it('root-run scripts read agent-written inputs only through lib/agent-file.js', () => {
    const expectations = {
      'scripts/handle-agent-outcome.js': /readAgentFileIfExists\(resultFile\)/,
      'scripts/manage-summaries.js': /readAgentFileIfExists\(resultFile/,
      'scripts/post-review.js': /readAgentFile\(file/,
      'scripts/execute-actions.js': /readAgentFileIfExists\(file/,
      'scripts/manage-usage-stats.js': /readAgentFileIfExists\(file\)/,
      'scripts/manage-codex-log.js': /readAgentFileTail\(logFile/,
      'scripts/manage-claude-log.js': /readAgentFile\(file\.path/,
      'scripts/manage-workspace-backup.js': /readAgentFileTail\(srcPath/,
      'scripts/save-agent-report.js': /readAgentFileIfExists\(file/,
      'scripts/nightly-crawl.js': /readAgentFile\(resultFile/,
      'scripts/rotate-codex-auth.js': /readAgentFileIfExists\(authPath/,
      'scripts/run-devcontainer-poststart.js': /readAgentFile\(filePath/,
    };
    for (const [file, re] of Object.entries(expectations)) expect(read(file), file).toMatch(re);
  });

  it('CI probes the helper as root against files planted by the agent user', () => {
    const ci = read('.github/workflows/ci.yaml');
    expect(ci).toContain('read-agent-file.js');
    expect(ci).toMatch(/mkfifo/);
  });
});
