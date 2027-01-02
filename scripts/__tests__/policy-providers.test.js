import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadSpec } from '../lib/agentic-yaml.js';
import { validateIndex, matchEntry, boundAccess, mergeAccess, evaluate, providersFor } from '../lib/policy-providers.js';
import { resolvePolicies } from '../resolve-policies.js';
import { assemble } from '../assemble-prompt.js';
import { sendCallback, providerEvents } from '../send-callback.js';
import { check } from '../policy-check.js';

const SPEC = (providers) => `
version: 1
bot: the-intern-bot
repos:
  pdata: Acme/provider-data
  prov: Acme/provider
  app: Acme/app
dispatch: { callers: {} }
policy_providers:
${providers}
agents:
  default:
    trigger: { comment: { verb: '*', on: [issue, pr] } }
    access: { repos: [{ name: $trigger.comment.repo, scope: read/write }] }
    prompt: hi
`;
const PROVIDER = `
  acme:
    identity: acme-app[bot]
    targets: ['Acme/*']
    required: true
    jurisdiction:
      file: { repo: pdata, path: jurisdiction.yaml, ref: main }
    policies:
      prompts: [{ repo: prov, path: prompts/policy.md, ref: v1 }]
      access: [{ repo: pdata, scope: read/write }, { repo: 'Acme/*', scope: read }]
    callbacks: [{ repo: prov, workflow: callback.yml, events: [run_completed, pr_pushed, ci_failed] }]
    takes_over: [merge_conflict]
`;
const load = (providers) => loadSpec(SPEC(providers));
const specOf = (providers = PROVIDER) => {
  const { spec, errors } = load(providers);
  expect(errors).toEqual([]);
  return spec;
};

describe('policy_providers schema', () => {
  it('accepts a full provider entry and an empty map', () => {
    specOf();
    specOf(' {}');
  });

  it.each([
    ['unknown provider key', PROVIDER.replace('required: true', 'required: true\n    bogus: 1'), /policy_providers.acme: unknown key 'bogus'/],
    ['missing targets', PROVIDER.replace("targets: ['Acme/*']", ''), /targets: non-empty list required/],
    ['target owner not allowlisted', PROVIDER.replace("targets: ['Acme/*']", "targets: ['Evil/*']"), /owner of 'Evil\/\*' is not allowlisted/],
    ['identity is the bot', PROVIDER.replace('acme-app[bot]', 'the-intern-bot[bot]'), /cannot be the bot itself/],
    ['unpinned jurisdiction file', PROVIDER.replace('path: jurisdiction.yaml, ref: main', 'path: jurisdiction.yaml'), /jurisdiction.file.ref: .*pinned/],
    ['unknown jurisdiction kind', PROVIDER.replace('file: { repo: pdata, path: jurisdiction.yaml, ref: main }', 'endpoint: https://x'), /unknown key 'endpoint'.*|exactly one of file/],
    ['unknown callback event', PROVIDER.replace('ci_failed]', 'deployed]'), /unknown event 'deployed'/],
    ['dispatch cannot be taken over', PROVIDER.replace('takes_over: [merge_conflict]', 'takes_over: [dispatch]'), /takes_over: unknown event 'dispatch'/],
    ['bad access scope', PROVIDER.replace('{ repo: pdata, scope: read/write }', '{ repo: pdata, scope: admin }'), /policies.access\[0\].scope/],
    ['path traversal', PROVIDER.replace('prompts/policy.md', '../x.md'), /relative path required/],
  ])('rejects %s', (_, providers, re) => {
    const { spec, errors } = load(providers);
    expect(spec).toBeNull();
    expect(errors.join('\n')).toMatch(re);
  });

  it('rejects two providers sharing an identity', () => {
    const { errors } = load(PROVIDER + PROVIDER.replace('  acme:', '  other:'));
    expect(errors.join('\n')).toMatch(/already used by provider 'acme'/);
  });
});

describe('jurisdiction index', () => {
  const entries = validateIndex({
    version: 1,
    entries: [
      { repo: 'Acme/app', branches: ['prov/*'], context: { project: 'app' }, access: [{ repo: 'Acme/provider-data', scope: 'read/write' }] },
      { repo: 'Acme/whole' },
    ],
  });

  it('matches repo + branch pattern; a branch-less entry covers the whole repo', () => {
    expect(matchEntry(entries, { repo: 'acme/app', branch: 'prov/x' })?.context).toEqual({ project: 'app' });
    expect(matchEntry(entries, { repo: 'Acme/app', branch: 'feature' })).toBeNull();
    expect(matchEntry(entries, { repo: 'Acme/app', branch: null })).toBeNull();
    expect(matchEntry(entries, { repo: 'Acme/whole', branch: null })?.repo).toBe('Acme/whole');
  });

  it.each([
    [{ version: 2, entries: [] }, /version must be 1/],
    [{ version: 1, entries: [{ repo: 'Acme/app', extra: 1 }] }, /unknown key 'extra'/],
    [{ version: 1, entries: [{ repo: 'nope' }] }, /owner\/repo required/],
    [{ version: 1, entries: [{ repo: 'A/b', access: [{ repo: 'A/c', scope: 'admin' }] }] }, /malformed entry/],
    [{ version: 1, entries: [], more: 1 }, /unknown key 'more'/],
  ])('rejects a malformed index %#', (doc, re) => {
    expect(() => validateIndex(doc)).toThrow(re);
  });

  it('bounds requested access by policies.access and never narrows existing access', () => {
    const spec = specOf();
    const p = spec.policy_providers.acme;
    const { granted, refused } = boundAccess(spec, p, [
      { repo: 'Acme/provider-data', scope: 'read/write' },
      { repo: 'Acme/other', scope: 'read' },
      { repo: 'Acme/other', scope: 'read/write' },
      { repo: 'Evil/x', scope: 'read' },
    ]);
    expect(granted).toEqual([{ repo: 'Acme/provider-data', scope: 'read/write' }, { repo: 'Acme/other', scope: 'read' }]);
    expect(refused).toEqual([{ repo: 'Acme/other', scope: 'read/write' }, { repo: 'Evil/x', scope: 'read' }]);
    expect(mergeAccess([{ repo: 'Acme/app', scope: 'read/write' }], [{ repo: 'acme/app', scope: 'read' }, ...granted]))
      .toEqual([{ repo: 'Acme/app', scope: 'read/write' }, { repo: 'Acme/provider-data', scope: 'read/write' }, { repo: 'Acme/other', scope: 'read' }]);
  });

  it('never matches an entry outside the provider targets', () => {
    const spec = specOf(PROVIDER.replace("targets: ['Acme/*']", "targets: [app]"));
    expect(providersFor(spec, 'Acme/elsewhere')).toEqual([]);
    const ix = [{ provider: 'acme', entries: validateIndex({ version: 1, entries: [{ repo: 'Acme/elsewhere' }] }) }];
    expect(evaluate(spec, ix, { repo: 'Acme/elsewhere' }).matches).toEqual([]);
  });
});

describe('resolve-policies', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-policies-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const INDEX = 'version: 1\nentries:\n  - repo: Acme/app\n    branches: [prov/*]\n    context: { project: app }\n    access: [{ repo: Acme/provider-data, scope: read/write }, { repo: Evil/x, scope: read }]\n';
  const files = {
    'Acme/provider-data:jurisdiction.yaml': { text: INDEX, sha: 'a'.repeat(40) },
    'Acme/provider:prompts/policy.md': { text: 'KEEP THE TRAILERS', sha: 'b'.repeat(40) },
  };
  const fetchFile = async ({ repo, path: p }) => {
    const f = files[`${repo}:${p}`];
    if (!f) throw new Error(`404 ${repo}:${p}`);
    return f;
  };
  const run = async ({ providers = PROVIDER, agent = {}, pr = { number: 5, branch: 'prov/feature', head_sha: 'c'.repeat(40) }, fetch = fetchFile, reports = [] } = {}) => {
    const spec = specOf(providers);
    const agentFile = path.join(dir, 'agent.json');
    const out = path.join(dir, 'out.txt');
    fs.writeFileSync(agentFile, JSON.stringify({
      agent: 'default', event_kind: 'comment', target_repo: 'Acme/app', issue_number: '5',
      access: [{ repo: 'Acme/app', scope: 'read/write' }], spec, ...agent,
    }));
    const res = await resolvePolicies({ AGENT_FILE: agentFile, POLICY_FILE: path.join(dir, 'policy.json'), GITHUB_OUTPUT: out, APP_ID: '1', APP_PRIVATE_KEY: 'k' }, {
      mint: async () => 'tok', fetchFile: fetch, lookupPrFn: async () => pr, report: (t) => reports.push(t),
    });
    return { ...res, saved: JSON.parse(fs.readFileSync(agentFile, 'utf8')), output: fs.readFileSync(out, 'utf8'), cacheFile: JSON.parse(fs.readFileSync(path.join(dir, 'policy.json'), 'utf8')) };
  };

  it('applies context, pinned prompts, bounded access and callbacks on a match', async () => {
    const { saved, output, cacheFile } = await run();
    expect(saved.policy).toMatchObject({
      provider: 'acme', identity: 'acme-app[bot]', context: { project: 'app' }, pr: 5, branch: 'prov/feature', start_head_sha: 'c'.repeat(40),
      jurisdiction: { repo: 'Acme/provider-data', path: 'jurisdiction.yaml', ref: 'main', sha: 'a'.repeat(40) },
      prompts: [{ repo: 'Acme/provider', path: 'prompts/policy.md', ref: 'v1', sha: 'b'.repeat(40) }],
      access_refused: [{ repo: 'Evil/x', scope: 'read' }],
      callbacks: [{ repo: 'Acme/provider', workflow: 'callback.yml', events: ['run_completed', 'pr_pushed', 'ci_failed'] }],
      taken_over: false,
    });
    expect(saved.access).toEqual([{ repo: 'Acme/app', scope: 'read/write' }, { repo: 'Acme/provider-data', scope: 'read/write' }]);
    expect(output).toContain(`access=${JSON.stringify(saved.access)}`);
    expect(output).toContain('policy_provider=acme');
    expect(output).toContain('policy_callbacks=true');
    expect(cacheFile.applied).toBe('acme');
    expect(cacheFile.providers[0].prompts[0].text).toBe('KEEP THE TRAILERS');
  });

  it('leaves the agent untouched when nothing matches, or for non-hook triggers', async () => {
    const miss = await run({ pr: { number: 5, branch: 'feature', head_sha: 'c'.repeat(40) } });
    expect(miss.saved.policy).toBeUndefined();
    expect(miss.saved.access).toEqual([{ repo: 'Acme/app', scope: 'read/write' }]);
    expect(miss.output).toContain('policy_provider=\n');
    const issue = await run({ pr: null });
    expect(issue.saved.policy).toBeUndefined();
    let fetched = false;
    const sched = await run({ agent: { event_kind: 'schedule' }, fetch: async () => { fetched = true; } });
    expect(fetched).toBe(false);
    expect(sched.saved.policy).toBeUndefined();
  });

  it('fails closed for a required provider whose check is unreachable', async () => {
    await expect(run({ fetch: async () => { throw new Error('502'); } })).rejects.toThrow(/policy provider 'acme'.*502.*required provider: run skipped/);
  });

  it('runs without policies and reports to Telegram for a non-required provider', async () => {
    const reports = [];
    const { saved } = await run({ providers: PROVIDER.replace('required: true', 'required: false'), fetch: async () => { throw new Error('502'); }, reports });
    expect(saved.policy).toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/acme.*failed: 502.*without its policies/);
  });

  it('treats a malformed index as a failed check', async () => {
    const broken = { ...files, 'Acme/provider-data:jurisdiction.yaml': { text: 'version: 1\nentries: nope\n', sha: 'a'.repeat(40) } };
    await expect(run({ fetch: async ({ repo, path: p }) => broken[`${repo}:${p}`] })).rejects.toThrow(/entries must be a list/);
  });

  it('refuses a target claimed by two providers', async () => {
    const two = PROVIDER + PROVIDER.replace('  acme:', '  other:').replace('acme-app[bot]', 'other-app[bot]');
    await expect(run({ providers: two })).rejects.toThrow(/claimed by more than one policy provider \(acme, other\)/);
  });

  it('marks taken-over events so the-intern skips its own agent', async () => {
    const { saved, output } = await run({ agent: { event_kind: 'merge_conflict' } });
    expect(saved.policy.taken_over).toBe(true);
    expect(output).toContain('taken_over=true');
  });
});

describe('assemble-prompt with a policy provider', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-policy-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const build = (agent, cache) => {
    const w = (n, c) => { const f = path.join(dir, n); fs.writeFileSync(f, c); return f; };
    const env = {
      AGENT_FILE: w('agent.json', JSON.stringify({ agent: 'default', prompt: 'P', access: [], actions: [], params: {}, target_repo: 'Acme/app', issue_number: '5', ...agent })),
      CLEAN_PROMPT_FILE: w('clean.txt', 'req'), STYLE_FILE: w('style.md', 'STYLE RULES'),
      OUT_FILE: path.join(dir, 'prompt.txt'), MODEL_OUT_FILE: path.join(dir, 'model.txt'), SCRIPTS_DIR: '/infra/scripts',
      POLICY_CACHE_OUT: path.join(dir, 'cache.json'),
      ...(cache ? { POLICY_FILE: w('policy.json', JSON.stringify(cache)) } : {}),
    };
    return assemble(env);
  };
  const cache = { applied: 'acme', providers: [{ provider: 'acme', prompts: [{ text: 'KEEP THE TRAILERS' }] }] };
  const policy = { provider: 'acme', identity: 'acme-app[bot]', repo: 'Acme/app', pr: 5, branch: 'prov/x', context: { project: 'app' }, jurisdiction: { repo: 'r', path: 'p', ref: 'main', sha: 's' }, prompts: [] };

  it('appends the policy prompts and context after the style rules, plus the policy-check hint', () => {
    const prompt = build({ policy }, cache);
    expect(prompt).toContain("under the jurisdiction of policy provider 'acme'");
    expect(prompt).toContain('{"project":"app"}');
    expect(prompt.indexOf('KEEP THE TRAILERS')).toBeGreaterThan(prompt.indexOf('STYLE RULES'));
    expect(prompt.indexOf('KEEP THE TRAILERS')).toBeLessThan(prompt.indexOf('New request:'));
    expect(prompt).toContain('node /infra/scripts/policy-check.js');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'cache.json'), 'utf8')).applied).toBe('acme');
  });

  it('is unchanged without a provider match or configured providers', () => {
    const none = build({}, { applied: null, providers: [] });
    expect(none).not.toMatch(/policy provider|policy-check/i);
    expect(build({})).toBe(none);
  });
});

describe('provider callbacks', () => {
  let dir;
  let calls;
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-cb-'));
    calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204, json: async () => ({ default_branch: 'main' }), text: async () => '' };
    };
  });
  afterEach(() => { globalThis.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });

  const cb = { repo: 'Acme/provider', workflow: 'callback.yml', events: ['run_completed', 'pr_pushed', 'ci_failed'] };
  const policy = { provider: 'acme', repo: 'Acme/app', pr: 5, context: { project: 'app' }, start_head_sha: 'old', callbacks: [cb], taken_over: false };
  const send = (agent, result = 'success', pr = { number: 5, head: { ref: 'prov/x', sha: 'new' } }) => {
    const f = path.join(dir, 'agent.json');
    fs.writeFileSync(f, JSON.stringify({ bot_login: 'the-intern-bot[bot]', event_kind: 'comment', issue_number: '5', ...agent }));
    return sendCallback({ AGENT_FILE: f, RUN_RESULT: result, RUN_URL: 'https://run', APP_ID: '1', APP_PRIVATE_KEY: 'k' }, { mint: async () => 'tok', findPrFn: async () => pr });
  };
  const posted = () => calls.filter((c) => c.init?.method === 'POST').map((c) => ({ url: c.url, ...JSON.parse(c.init.body) }));

  it('fires run_completed and pr_pushed with the dispatch payload shape plus `event`', async () => {
    await send({ policy });
    const p = posted();
    expect(p.map((x) => x.inputs.event)).toEqual(['pr_pushed', 'run_completed']);
    expect(p[0].url).toBe('https://api.github.com/repos/Acme/provider/actions/workflows/callback.yml/dispatches');
    expect(p[1].inputs).toEqual({
      status: 'success', run_url: 'https://run', pr: '5', issue: '', branch: 'prov/x', head_sha: 'new', context: '{"project":"app"}', event: 'run_completed',
    });
  });

  it('skips pr_pushed when the head did not move', async () => {
    await send({ policy }, 'success', { number: 5, head: { ref: 'prov/x', sha: 'old' } });
    expect(posted().map((x) => x.inputs.event)).toEqual(['run_completed']);
  });

  it('on a taken-over ci_failure fires only ci_failed, status skipped', async () => {
    await send({ event_kind: 'ci_failure', policy: { ...policy, taken_over: true } }, 'skipped');
    const p = posted();
    expect(p.map((x) => x.inputs.event)).toEqual(['ci_failed']);
    expect(p[0].inputs.status).toBe('skipped');
  });

  it('does not double-report run_completed when the dispatch callback targets the same workflow', () => {
    const agent = { event_kind: 'dispatch', dispatch: { callback: { repo: 'acme/provider', workflow: 'callback.yml' } }, policy };
    expect(providerEvents(agent, cb, { head: { sha: 'old' } })).toEqual([]);
  });
});

describe('policy-check helper', () => {
  const cache = {
    applied: null,
    providers: [
      { provider: 'acme', identity: 'acme-app[bot]', targets: ['Acme/*'], entries: [{ repo: 'Acme/app', branches: ['prov/*'], context: { p: 1 }, access: [] }], prompts: [{ text: 'RULES' }], error: null },
      { provider: 'down', identity: 'down[bot]', targets: ['Down/x'], entries: [], prompts: [], error: '502' },
    ],
  };

  it('answers in / not in / unknown with exit codes 0 / 1 / 2', () => {
    const yes = check(['Acme/app', 'prov/y'], { cache });
    expect(yes.code).toBe(0);
    expect(yes.out).toMatchObject({ in_jurisdiction: true, provider: 'acme', context: { p: 1 }, applied: false, policies: ['RULES'] });
    expect(check(['Acme/app', 'main'], { cache }).code).toBe(1);
    expect(check(['Other/x'], { cache }).code).toBe(1);
    expect(check(['Down/x'], { cache }).code).toBe(2);
    expect(check(['nope'], { cache }).code).toBe(2);
    expect(check(['Acme/app'], { cache: null }).code).toBe(1);
  });

  it('resolves a PR number to its head branch', () => {
    const res = check(['Acme/app', '12'], { cache: { ...cache, applied: 'acme' }, headBranch: () => 'prov/z' });
    expect(res.out).toMatchObject({ in_jurisdiction: true, pr: 12, branch: 'prov/z', applied: true });
    expect(res.out.policies).toBeUndefined();
    expect(check(['Acme/app', '12'], { cache, headBranch: () => { throw new Error('no'); } }).code).toBe(2);
  });
});
