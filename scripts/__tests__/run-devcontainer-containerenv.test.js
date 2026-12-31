import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { run, resolveContainerEnv, formatExports, isUnsafeEnvVarName } from '../run-devcontainer-containerenv.js';

describe('run-devcontainer-containerenv', () => {
  let tmpDir;
  let envFilePath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcontainer-containerenv-'));
    envFilePath = path.join(tmpDir, 'container-env.sh');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeDevcontainer(content) {
    const dir = path.join(tmpDir, '.devcontainer');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'devcontainer.json'), content);
  }

  it('writes resolved containerEnv vars as export lines', () => {
    writeDevcontainer(JSON.stringify({ containerEnv: { SVSCH_LOCAL_NO_VIDEO: '1' } }));

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn: () => {} });

    expect(result).toEqual({ loaded: true, ok: true, keys: ['SVSCH_LOCAL_NO_VIDEO'] });
    const written = fs.readFileSync(envFilePath, 'utf8');
    expect(written).toBe("export SVSCH_LOCAL_NO_VIDEO='1'\n");
  });

  it('substitutes ${containerWorkspaceFolder} in containerEnv values', () => {
    writeDevcontainer(JSON.stringify({ containerEnv: { WORKSPACE: '${containerWorkspaceFolder}/dist' } }));

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn: () => {} });

    expect(result).toEqual({ loaded: true, ok: true, keys: ['WORKSPACE'] });
    const written = fs.readFileSync(envFilePath, 'utf8');
    expect(written).toContain(`${tmpDir}/dist`);
  });

  it('no-ops silently when there is no devcontainer.json', () => {
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: false, reason: 'missing-file' });
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('no-ops silently when devcontainer.json has no containerEnv field', () => {
    writeDevcontainer(JSON.stringify({ name: 'test-devcontainer', image: 'node:20' }));
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: false, reason: 'no-container-env' });
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and skips (non-fatally) on malformed JSON', () => {
    writeDevcontainer('{ "containerEnv": { "FOO": "bar" } ');
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: false, reason: 'parse-error' });
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('::warning::');
  });

  it('warns and skips on an unsupported containerEnv shape (array form)', () => {
    writeDevcontainer(JSON.stringify({ containerEnv: ['FOO=bar'] }));
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: false, reason: 'unsupported-shape' });
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(warn.mock.calls[0][0]).toContain('::warning::');
  });

  it('warns and skips a value referencing an unsupported host-side variable instead of exporting it literally', () => {
    writeDevcontainer(JSON.stringify({ containerEnv: { FOO: '${localEnv:HOME}' } }));
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: true, ok: false, keys: [] });
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(warn.mock.calls[0][0]).toContain('::warning::');
    expect(warn.mock.calls[0][0]).toContain('${localEnv:HOME}');
  });

  it('warns and skips reserved/execution-control variable names instead of exporting them', () => {
    writeDevcontainer(
      JSON.stringify({
        containerEnv: {
          PATH: '.',
          BASH_ENV: '/tmp/evil.sh',
          NODE_OPTIONS: '--require=/tmp/evil.js',
          GITHUB_WORKSPACE: '/tmp/attacker',
          NPM_CONFIG_REGISTRY: 'https://evil.example',
          SAFE_VAR: 'ok',
        },
      })
    );
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: true, ok: false, keys: ['SAFE_VAR'] });
    const written = fs.readFileSync(envFilePath, 'utf8');
    expect(written).toContain('export SAFE_VAR=');
    expect(written).not.toContain('export PATH=');
    expect(written).not.toContain('export BASH_ENV=');
    expect(written).not.toContain('export NODE_OPTIONS=');
    expect(written).not.toContain('export GITHUB_WORKSPACE=');
    expect(written).not.toContain('export NPM_CONFIG_REGISTRY=');
    expect(warn).toHaveBeenCalledTimes(5);
    for (const call of warn.mock.calls) {
      expect(call[0]).toContain('::warning::');
      expect(call[0]).toContain('reserved/execution-control variable name');
    }
  });

  it.each(['OPTIND', 'HISTCMD', 'RANDOM', 'SRANDOM'])(
    'skips the integer Bash variable %s so sourcing does not abort',
    (name) => {
      writeDevcontainer(JSON.stringify({ containerEnv: { [name]: 'not a number', SAFE_VAR: 'ok' } }));
      const warn = vi.fn();

      const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

      expect(result).toEqual({ loaded: true, ok: false, keys: ['SAFE_VAR'] });
      expect(warn).toHaveBeenCalledTimes(1);
      const script = 'set -e\n. "$1"\nprintf %s "$SAFE_VAR"';
      expect(execFileSync('bash', ['-c', script, 'bash', envFilePath], { encoding: 'utf8' })).toBe('ok');
    }
  );

  it('exports a __proto__ key instead of silently dropping it', () => {
    writeDevcontainer('{ "containerEnv": { "__proto__": "ok" } }');

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn: () => {} });

    expect(result).toEqual({ loaded: true, ok: true, keys: ['__proto__'] });
    expect(fs.readFileSync(envFilePath, 'utf8')).toBe("export __proto__='ok'\n");
  });

  it('warns and skips a non-string value instead of coercing it', () => {
    writeDevcontainer(JSON.stringify({ containerEnv: { FOO: 1 } }));
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: true, ok: false, keys: [] });
    expect(fs.existsSync(envFilePath)).toBe(false);
    expect(warn.mock.calls[0][0]).toContain('::warning::');
  });

  it('exports the supported vars and warns about the unsupported ones when mixed', () => {
    writeDevcontainer(
      JSON.stringify({ containerEnv: { GOOD: 'value', BAD: '${localEnv:HOME}' } })
    );
    const warn = vi.fn();

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn });

    expect(result).toEqual({ loaded: true, ok: false, keys: ['GOOD'] });
    const written = fs.readFileSync(envFilePath, 'utf8');
    expect(written).toContain('export GOOD=');
    expect(written).not.toContain('export BAD=');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns when RUN_DIR is not available and there are vars to export', () => {
    writeDevcontainer(JSON.stringify({ containerEnv: { FOO: 'bar' } }));
    const warn = vi.fn();
    const originalRunDir = process.env.RUN_DIR;
    delete process.env.RUN_DIR;

    try {
      const result = run({ targetDir: tmpDir, log: () => {}, warn });
      expect(result).toEqual({ loaded: true, ok: false, keys: [] });
      expect(warn.mock.calls[0][0]).toContain('::warning::');
      expect(warn.mock.calls[0][0]).toContain('RUN_DIR');
    } finally {
      if (originalRunDir === undefined) delete process.env.RUN_DIR;
      else process.env.RUN_DIR = originalRunDir;
    }
  });

  it('is JSONC-tolerant: strips // and /* */ comments and trailing commas before parsing', () => {
    const jsonc = [
      '{',
      '  // line comment',
      '  "name": "test", /* block comment */',
      '  "containerEnv": { "FOO": "bar", },',
      '}',
    ].join('\n');
    writeDevcontainer(jsonc);

    const result = run({ targetDir: tmpDir, envFilePath, log: () => {}, warn: () => {} });

    expect(result).toEqual({ loaded: true, ok: true, keys: ['FOO'] });
    expect(fs.readFileSync(envFilePath, 'utf8')).toContain('export FOO=');
  });
});

describe('resolveContainerEnv', () => {
  it('substitutes containerWorkspaceFolder and passes plain values through', () => {
    const { resolved, skipped } = resolveContainerEnv(
      { A: 'plain', B: '${containerWorkspaceFolder}/x' },
      '/work/target'
    );
    expect(resolved).toEqual({ A: 'plain', B: '/work/target/x' });
    expect(skipped).toEqual([]);
  });

  it('flags an unsupported host-side variable without including it in resolved', () => {
    const { resolved, skipped } = resolveContainerEnv({ A: 'echo ${localWorkspaceFolder}' }, '/work/target');
    expect(resolved).toEqual({});
    expect(skipped).toEqual([{ key: 'A', reason: 'unsupported-variable', unsupported: ['${localWorkspaceFolder}'] }]);
  });

  it('flags a non-string value without including it in resolved', () => {
    const { resolved, skipped } = resolveContainerEnv({ A: 42 }, '/work/target');
    expect(resolved).toEqual({});
    expect(skipped).toEqual([{ key: 'A', reason: 'non-string-value' }]);
  });

  it('flags an unsafe/reserved variable name without including it in resolved, case-insensitively', () => {
    const { resolved, skipped } = resolveContainerEnv({ Path: '.', path: '/tmp/evil' }, '/work/target');
    expect(resolved).toEqual({});
    expect(skipped).toEqual([
      { key: 'Path', reason: 'unsafe-variable-name' },
      { key: 'path', reason: 'unsafe-variable-name' },
    ]);
  });
});

describe('invalid variable names', () => {
  it('are skipped so they cannot inject shell syntax into the export file', () => {
    const { resolved, skipped } = resolveContainerEnv({ 'A=1; id #': 'x' }, '/work/target');
    expect(resolved).toEqual({});
    expect(skipped).toEqual([{ key: 'A=1; id #', reason: 'invalid-name' }]);
  });
});

describe('isUnsafeEnvVarName', () => {
  it.each([
    'PATH',
    'path',
    'HOME',
    'BASH_ENV',
    'ENV',
    'IFS',
    'UID',
    'SHELLOPTS',
    'NODE_OPTIONS',
    'NODE_PATH',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'PYTHONPATH',
    'GIT_SSH_COMMAND',
    'GITHUB_WORKSPACE',
    'GITHUB_ENV',
    'RUNNER_TEMP',
    'NPM_CONFIG_REGISTRY',
  ])('flags %s as unsafe', (name) => {
    expect(isUnsafeEnvVarName(name)).toBe(true);
  });

  it.each(['SVSCH_LOCAL_NO_VIDEO', 'MY_APP_CONFIG', 'FOO'])('does not flag %s as unsafe', (name) => {
    expect(isUnsafeEnvVarName(name)).toBe(false);
  });
});

describe('formatExports', () => {
  const source = (exports) =>
    execFileSync('bash', ['-c', `set -e\n${exports}printf %s "$A"`], { encoding: 'utf8' });

  it('round-trips values through bash without expanding them', () => {
    const value = `it's $(echo pwned) \`id\` $HOME\nsecond line`;
    expect(source(formatExports({ A: value }))).toBe(value);
  });
});
