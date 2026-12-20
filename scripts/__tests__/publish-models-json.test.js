import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, vi } from 'vitest';
import {
  backendsFromAgentic, parseCodexCatalog, loadCodexModels, buildModelsJson, validateModelsJson, publish, main,
} from '../publish-models-json.js';

const good = () => buildModelsJson({ backends: ['claude', 'codex'], claudeModels: ['a'], codexModels: ['b'], now: new Date('2026-01-02T03:04:05Z') });

describe('generation', () => {
  it('finds backends in agentic.yaml', () => {
    expect(backendsFromAgentic('backend: claude\n# codex')).toEqual(['claude', 'codex']);
    expect(backendsFromAgentic('backend: claude')).toEqual(['claude']);
  });
  it('parses codex catalog, dropping hidden models', () => {
    expect(parseCodexCatalog({ models: [{ slug: 'x', visibility: 'list' }, { slug: 'h', visibility: 'hide' }] })).toEqual(['x']);
  });
  it('falls back to the manual list when codex fails or is empty', () => {
    expect(loadCodexModels({ run: () => { throw new Error('nope'); } }).source).toBe('manual');
    expect(loadCodexModels({ run: () => '{"models":[]}' }).source).toBe('manual');
    expect(loadCodexModels({ run: () => '{"models":[{"slug":"z","visibility":"list"}]}' })).toEqual({ models: ['z'], source: 'codex-cli' });
  });
  it('builds the documented shape', () => {
    expect(good()).toEqual({ updated: '2026-01-02T03:04:05.000Z', backends: { claude: ['a'], codex: ['b'] } });
  });
});

describe('validateModelsJson', () => {
  it('accepts a good doc', () => expect(validateModelsJson(good())).toBeTruthy());
  it.each([
    [null], [{ updated: 'x', backends: { claude: ['a'] } }], [{ updated: '2026-01-01', backends: {} }],
    [{ updated: '2026-01-01', backends: { claude: [] } }], [{ updated: '2026-01-01', backends: { claude: ['a', 'a'] } }],
    [{ updated: '2026-01-01', backends: { claude: [1] } }],
  ])('rejects %j', (doc) => expect(() => validateModelsJson(doc)).toThrow());
});

describe('main', () => {
  const env = { ANTHROPIC_ACCESS_TOKEN: 'k', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  const loadCodexFn = () => ({ models: ['c1'], source: 'codex-cli' });
  it('publishes validated JSON', async () => {
    const publishFn = vi.fn();
    await main(env, { fetchModelsFn: async () => [{ id: 'm2' }, { id: 'm1' }], publishFn, loadCodexFn });
    expect(publishFn.mock.calls[0][0].backends.claude).toEqual(['m1', 'm2']);
  });
  it('does not publish when the Claude list is empty', async () => {
    const publishFn = vi.fn();
    process.exitCode = 0;
    await main(env, { fetchModelsFn: async () => [], publishFn, loadCodexFn });
    expect(publishFn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});

describe('publish', () => {
  it('force-pushes a single orphan commit', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-'));
    const remote = path.join(root, 'r.git');
    execSync(`git init -q --bare ${remote}`);
    publish(good(), { remoteUrl: remote });
    publish(good(), { remoteUrl: remote });
    expect(execSync(`git -C ${remote} rev-list --count models`, { encoding: 'utf8' }).trim()).toBe('1');
    expect(JSON.parse(execSync(`git -C ${remote} show models:models.json`, { encoding: 'utf8' })).backends.claude).toEqual(['a']);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
