import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const broker = require('../fly-broker.js');
const cli = require('../intern-fly.js');
const { flyBlock } = require('../assemble-prompt.js');
const { loadSpec } = require('../lib/agentic-yaml.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fly-'));
const OIDC_ENV = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token?x=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req' };

describe('fly-broker register', () => {
  it('asks for the register audience and forwards the run target', async () => {
    const dir = tmp();
    const calls = [];
    const fetchImpl = vi.fn(async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith('https://oidc.example')) return { ok: true, json: async () => ({ value: 'jwt-register' }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ enabled: true, level: 'read', org: 'o' }) };
    });
    const st = await broker.register({
      ...OIDC_ENV, FLY_BROKER_URL: 'https://w.example/', TARGET_REPO: 'o/r', ISSUE_NUMBER: '7', EVENT_TYPE: 'issue_comment', COMMENT_ID: '11',
      OUT_FILE: path.join(dir, 's.json'),
    }, { fetchImpl });
    expect(st).toMatchObject({ enabled: true, level: 'read' });
    expect(new URL(calls[0].url).searchParams.get('audience')).toBe('the-intern-fly-register');
    expect(calls[1].url).toBe('https://w.example/fly/register');
    expect(calls[1].init.headers.Authorization).toBe('Bearer jwt-register');
    expect(JSON.parse(calls[1].init.body)).toEqual({ target_repo: 'o/r', issue_number: '7', event_type: 'issue_comment', comment_id: '11' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 's.json'), 'utf8')).enabled).toBe(true);
  });
  it('fails soft: an outage or missing OIDC writes a disabled status', async () => {
    const dir = tmp();
    const out = path.join(dir, 's.json');
    const st = await broker.register({ FLY_BROKER_URL: 'https://w.example', TARGET_REPO: 'o/r', OUT_FILE: out }, { fetchImpl: vi.fn() });
    expect(st).toMatchObject({ enabled: false, reason: expect.stringMatching(/id-token/) });
    const st2 = await broker.register({ ...OIDC_ENV, FLY_BROKER_URL: 'https://w.example', TARGET_REPO: 'o/r', OUT_FILE: out }, {
      fetchImpl: async (u) => (String(u).startsWith('https://oidc') ? { ok: true, json: async () => ({ value: 'j' }) } : { ok: false, status: 503, text: async () => 'down' }),
    });
    expect(st2).toMatchObject({ enabled: false, reason: expect.stringMatching(/503/) });
  });
  it('refresh writes an agent-audience token, readable but not writable by others', async () => {
    const dir = tmp();
    const file = path.join(dir, 'token');
    let aud;
    await broker.refreshOnce({ ...OIDC_ENV, TOKEN_FILE: file }, {
      fetchImpl: async (u) => { aud = new URL(String(u)).searchParams.get('audience'); return { ok: true, json: async () => ({ value: 'jwt-agent' }) }; },
    });
    expect(aud).toBe('the-intern-fly');
    expect(fs.readFileSync(file, 'utf8').trim()).toBe('jwt-agent');
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
  });
});

describe('intern-fly CLI', () => {
  it('parses ops into broker requests', () => {
    expect(cli.parseArgs(['logs', 'app', '--machine', 'abc', '--limit', '50'])).toEqual({ op: 'logs', args: { app: 'app', machine: 'abc', limit: 50 } });
    expect(cli.parseArgs(['machine-restart', 'a', 'm'])).toEqual({ op: 'machine-restart', args: { app: 'a', machine: 'm' } });
    expect(cli.parseArgs(['machine-create', 'a', '--config', '{"image":"x"}'])).toEqual({ op: 'machine-create', args: { app: 'a', config: { image: 'x' } } });
    expect(cli.parseArgs(['machine-scale', 'a', 'm', '--memory', '512'])).toEqual({ op: 'machine-scale', args: { app: 'a', machine: 'm', memory_mb: 512 } });
    expect(cli.parseArgs(['help'])).toBeNull();
    expect(() => cli.parseArgs(['secrets', 'a'])).toThrow(/unknown op/);
    expect(() => cli.parseArgs(['status'])).toThrow(/expected/);
  });
  it('sends the run token and prints the result', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'token'), 'jwt\n');
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ enabled: true }));
    const out = [];
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: ['l1', 'l2'] }) }));
    const code = await cli.main(['logs', 'app'], {
      INTERN_FLY_URL: 'https://w.example', INTERN_FLY_TOKEN_FILE: path.join(dir, 'token'), INTERN_FLY_STATUS_FILE: path.join(dir, 'status.json'),
    }, { fetchImpl, out: (s) => out.push(s), err: () => {} });
    expect(code).toBe(0);
    expect(out).toEqual(['l1\nl2']);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://w.example/fly');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer jwt');
  });
  it('exits early when the run has no Fly access', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ enabled: false, reason: 'nope' }));
    const err = [];
    const code = await cli.main(['apps'], { INTERN_FLY_STATUS_FILE: path.join(dir, 'status.json') }, { err: (s) => err.push(s), fetchImpl: vi.fn() });
    expect(code).toBe(3);
    expect(err[0]).toMatch(/nope/);
  });
  it('installs a root-owned wrapper with the paths baked in', () => {
    const dir = tmp();
    const bin = cli.installWrapper(dir, { url: 'https://w.example', tokenFile: '/run/fly/token', statusFile: '/run/fly/status.json', script: '/t/intern-fly.js' });
    const shim = fs.readFileSync(path.join(bin, 'intern-fly'), 'utf8');
    expect(shim).toContain("INTERN_FLY_URL='https://w.example'");
    expect(shim).toContain("exec node '/t/intern-fly.js'");
    expect(fs.statSync(path.join(bin, 'intern-fly')).mode & 0o777).toBe(0o755);
  });
});

describe('assemble-prompt fly block', () => {
  const file = (o) => { const d = tmp(); const f = path.join(d, 's.json'); fs.writeFileSync(f, JSON.stringify(o)); return f; };
  it('is empty when Fly is not enabled', () => {
    expect(flyBlock({})).toBe('');
    expect(flyBlock({ FLY_STATUS_FILE: file({ enabled: false }) })).toBe('');
  });
  it('tells a read-only agent to ask instead of working around it', () => {
    const b = flyBlock({ FLY_STATUS_FILE: file({ enabled: true, level: 'read', org: 'o' }) });
    expect(b).toMatch(/intern-fly/);
    expect(b).toMatch(/read-only/);
    expect(b).toMatch(/fly=write/);
  });
  it('states the write prefix when granted', () => {
    const b = flyBlock({ FLY_STATUS_FILE: file({ enabled: true, level: 'write', org: 'o', write_prefix: 'r-pr-7', limits: { max_apps_per_pr: 2, max_machines_per_pr: 4 } }) });
    expect(b).toMatch(/r-pr-7/);
  });
});

describe('agentic.yaml fly registry', () => {
  const base = fs.readFileSync(new URL('../../agentic.yaml', import.meta.url), 'utf8');
  const withFly = (block) => loadSpec(base.replace(/\nfly:\n(?: {2}.*\n|\s*#.*\n)*/, `\nfly:\n${block}`));
  it('accepts the committed file', () => {
    expect(loadSpec(base).errors).toEqual([]);
  });
  it('resolves a registered org for its repo only', () => {
    const { spec, errors } = withFly('  grant_user: TheDeepestSpace\n  orgs:\n    my-org: { repos: [tbgwaf] }\n');
    expect(errors).toEqual([]);
    const { flyOrgForRepo } = require('../lib/agentic.js');
    expect(flyOrgForRepo(spec, 'TheDeepestSpace/tbgwaf', 'my-org')).toMatchObject({ org: 'my-org', token_secret: 'FLY_TOKEN_MY_ORG', grant_user: 'TheDeepestSpace' });
    expect(flyOrgForRepo(spec, 'TheDeepestSpace/calculator', 'my-org')).toBeNull();
    expect(flyOrgForRepo(spec, 'TheDeepestSpace/tbgwaf', 'other-org')).toBeNull();
  });
  it.each([
    ['bad slug', '  grant_user: x\n  orgs:\n    My_Org: { repos: [tbgwaf] }\n', /org slug/],
    ['unknown repo', '  grant_user: x\n  orgs:\n    o: { repos: [nope] }\n', /undefined repo alias/],
    ['foreign owner', '  grant_user: x\n  orgs:\n    o: { repos: [someone/else] }\n', /not allowlisted/],
    ['no grant_user', '  orgs:\n    o: { repos: [tbgwaf] }\n', /grant_user/],
    ['bot grant_user', '  grant_user: the-intern-bot[bot]\n', /grant_user/],
    ['limit too high', '  limits: { max_machines_per_pr: 500 }\n', /max_machines_per_pr/],
    ['unknown key', '  tokens: {}\n', /unknown key 'tokens'/],
  ])('rejects %s', (_n, block, re) => {
    expect(withFly(block).errors.join()).toMatch(re);
  });
});
