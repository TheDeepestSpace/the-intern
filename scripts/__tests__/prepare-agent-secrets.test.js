import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prepare, shellQuote } from '../prepare-agent-secrets.js';

// The trusted root step that turns authorized secret NAMES plus the
// workflow's toJSON(secrets) into the files the run consumes (issue #345):
// an env file sourced by run_as_dev.sh and a values file manage-run-log.js
// redacts with. Values must never reach stdout/stderr.

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-secrets-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const env = (requested, ctx, extra = {}) => ({
  REQUESTED_SECRETS: requested,
  SECRETS_CONTEXT: JSON.stringify(ctx),
  OUT_FILE: path.join(dir, 'agent-secrets.env'),
  VALUES_FILE: path.join(dir, 'agent-secrets.values.json'),
  ...extra,
});

describe('prepare-agent-secrets', () => {
  it('writes exactly the requested names as export lines and a values map, mode 0600', () => {
    const e = env('FLY_API_TOKEN,OTHER', { FLY_API_TOKEN: 'fly-123', OTHER: 'o-9', UNRELATED: 'nope' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = prepare(e);
    expect(res).toEqual({ injected: ['FLY_API_TOKEN', 'OTHER'], missing: [] });
    expect(fs.readFileSync(e.OUT_FILE, 'utf8')).toBe("export FLY_API_TOKEN='fly-123'\nexport OTHER='o-9'\n");
    expect(JSON.parse(fs.readFileSync(e.VALUES_FILE, 'utf8'))).toEqual({ FLY_API_TOKEN: 'fly-123', OTHER: 'o-9' });
    expect(fs.statSync(e.OUT_FILE).mode & 0o777).toBe(0o600);
    expect(fs.statSync(e.VALUES_FILE).mode & 0o777).toBe(0o600);
    // UNRELATED never leaves the context, and no VALUE is ever printed.
    expect(fs.readFileSync(e.OUT_FILE, 'utf8')).not.toContain('nope');
    for (const call of log.mock.calls.flat()) {
      expect(String(call)).not.toContain('fly-123');
      expect(String(call)).not.toContain('o-9');
    }
  });

  it('shell-escapes values with quotes and newlines safely', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    const e = env('TRICKY', { TRICKY: "line1\n$(rm -rf /)'; echo pwned" });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    prepare(e);
    const content = fs.readFileSync(e.OUT_FILE, 'utf8');
    expect(content.startsWith('export TRICKY=')).toBe(true);
    // Everything after the = is a single-quoted literal (with the escaped-quote dance).
    expect(content).toBe(`export TRICKY='line1\n$(rm -rf /)'\\''; echo pwned'\n`);
  });

  it('warns (names only) for requested secrets that do not exist, without failing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const e = env('PRESENT,ABSENT', { PRESENT: 'v' });
    expect(prepare(e)).toEqual({ injected: ['PRESENT'], missing: ['ABSENT'] });
    expect(warn.mock.calls.flat().join()).toContain('ABSENT');
    expect(warn.mock.calls.flat().join()).not.toContain('v');
  });

  it('refuses invalid or forbidden names reaching this step (defense in depth)', () => {
    expect(() => prepare(env('lower', { lower: 'v' }))).toThrow(/failed validation/);
    expect(() => prepare(env('GITHUB_TOKEN', { GITHUB_TOKEN: 'v' }))).toThrow(/failed validation/);
  });

  it('fails closed on a malformed secrets context', () => {
    expect(() => prepare({ REQUESTED_SECRETS: 'A_B', SECRETS_CONTEXT: 'not json', OUT_FILE: path.join(dir, 'o'), VALUES_FILE: path.join(dir, 'v') })).toThrow(/not valid JSON/);
    expect(() => prepare({ REQUESTED_SECRETS: 'A_B', SECRETS_CONTEXT: '[1]', OUT_FILE: path.join(dir, 'o'), VALUES_FILE: path.join(dir, 'v') })).toThrow(/JSON object/);
  });

  it('does nothing when no secrets were requested', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const e = env('', {});
    expect(prepare(e)).toEqual({ injected: [], missing: [] });
    expect(fs.existsSync(e.OUT_FILE)).toBe(false);
  });
});
