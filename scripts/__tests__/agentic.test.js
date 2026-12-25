import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { describe, it, expect } from 'vitest';
import { loadSpec, loadSpecObject, explain, accessAllows, route, branchPattern, resolveAction, eventFromWebhook, eventFromTelegram, eventFromDispatch, authorizeSecrets } from '../lib/agentic-yaml.js';
import { main } from '../validate-agentic.js';

const ROOT_FILE = path.join(import.meta.dirname, '..', '..', 'agentic.yaml');
const rootText = fs.readFileSync(ROOT_FILE, 'utf8');

const BASE = `
version: 1
repos:
  data: Acme/data
  proj: Acme/proj
  tool: Acme/tool
agents:
`;
const load = agents => loadSpec(BASE + agents);
const errs = agents => load(agents).errors;

describe('agentic.yaml (checked in)', () => {
  it('is valid', () => {
    expect(loadSpec(rootText).errors).toEqual([]);
  });

  it('validator CLI exits 0 for it and 1 for a broken file', () => {
    const log = console.log;
    console.log = () => {};
    try {
      expect(main([ROOT_FILE])).toBe(0);
    } finally {
      console.log = log;
    }
    const tmp = path.join(import.meta.dirname, 'tmp-bad-agentic.yaml');
    fs.writeFileSync(tmp, 'version: 2\nagents: {}\n');
    const e = console.error;
    console.error = () => {};
    try {
      expect(main([tmp])).toBe(1);
    } finally {
      console.error = e;
      fs.unlinkSync(tmp);
    }
  });
});

describe('validation', () => {
  it('rejects bad YAML, version and unknown keys', () => {
    expect(loadSpec('a: [').errors[0]).toMatch(/invalid YAML/);
    expect(loadSpec('version: 2\nagents: {x: 1}').errors).toContain('version: must be 1');
    expect(errs(`  a:\n    trigger: {manual: {}}\n    prompt: hi\n    bogus: 1\n`)).toContain("agents.a: unknown key 'bogus'");
  });

  it('requires exactly one trigger and one prompt source', () => {
    expect(errs(`  a:\n    trigger: {manual: {}, comment: {}}\n    prompt: hi\n`).join()).toMatch(/exactly one of/);
    expect(errs(`  a:\n    trigger: {manual: {}}\n`).join()).toMatch(/prompt\|prompt_file/);
  });

  it('rejects undefined repo aliases and bad scopes', () => {
    const e = errs(`  a:\n    trigger: {manual: {}}\n    access: {repos: [{name: nope, scope: admin}]}\n    prompt: hi\n`);
    expect(e.join()).toMatch(/undefined repo alias 'nope'/);
    expect(e.join()).toMatch(/scope/);
  });

  it('rejects unknown variables and vars the trigger does not provide', () => {
    const e = errs(`  a:\n    trigger: {manual: {parameters: {n: integer}}}\n    prompt: do $trigger.commit.sha $param.n $param.zzz\n`);
    expect(e).toHaveLength(2);
    expect(e.join()).toMatch(/\$trigger\.commit\.sha/);
    expect(e.join()).toMatch(/\$param\.zzz/);
  });

  it('never allows free-form comment params or text as an access repo', () => {
    const e = errs(`  a:\n    trigger: {comment: {params: {repo: string}}}\n    access: {repos: [{name: $trigger.comment.param.repo, scope: read}]}\n    prompt: hi\n`);
    expect(e.join()).toMatch(/not a trusted source/);
  });

  it('requires a commit author (loop avoidance) and branch', () => {
    const e = errs(`  a:\n    trigger: {commit: {repo: data}}\n    prompt: hi\n`).join();
    expect(e).toMatch(/branch: required/);
    expect(e).toMatch(/author: required/);
  });

  it('checks prompt_file repo is in access or prompt_repos, and path', () => {
    const f = (extra, pf) => errs(`  a:\n    trigger: {manual: {}}\n    ${extra}\n    prompt_file: ${pf}\n`);
    expect(f('', '{repo: tool, path: p.md}').join()).toMatch(/must be in access or prompt_repos/);
    expect(f('access: {repos: [{name: tool, scope: read}]}', '{repo: tool, path: p.md}')).toEqual([]);
    expect(f('access: {repos: [{name: tool, scope: read}]}', '{repo: tool, path: ../p.md}').join()).toMatch(/path/);
  });

  it('validates dispatch_agent targets, params and access', () => {
    const base = (withs, access = 'access: {repos: [{name: proj, scope: read}]}') => errs(`
  planner:
    trigger: {manual: {}}
    ${access}
    prompt: hi
    actions:
      - name: go
        parameters: {n: integer}
        dispatch_agent: {agent: impl, with: ${withs}}
  impl:
    trigger: {manual: {parameters: {repo: string, n: integer}}}
    prompt: hi
`);
    expect(base('{repo: proj, n: $n}')).toEqual([]);
    expect(base('{repo: proj}').join()).toMatch(/missing parameter 'n'/);
    expect(base('{repo: proj, n: $n, x: 1}').join()).toMatch(/unknown parameter 'x'/);
    expect(base('{repo: tool, n: $n}').join()).toMatch(/not in the agent's access/);
    expect(base('{repo: proj, n: $nope}').join()).toMatch(/unknown variable/);
    expect(errs(`  a:\n    trigger: {manual: {}}\n    prompt: hi\n    actions: [{name: x, dispatch_agent: {agent: ghost}}]\n`).join()).toMatch(/unknown agent 'ghost'/);
  });

  it('validates system triggers (ci_failure, merge_conflict, review)', () => {
    const ok = `  a:
    trigger: {ci_failure: {pr_authors: ["bot[bot]"], skip_preexisting: true}}
    access: {repos: [{name: $trigger.ci_failure.repo, scope: read/write}]}
    prompt: 'fix $repo#$issue_number'
    request: 'CI failed ($trigger.ci_failure.conclusion) at $trigger.ci_failure.head_sha'
`;
    expect(errs(ok)).toEqual([]);
    // The PR-author gate is mandatory: no list must never mean "any PR".
    expect(errs(ok.replace('pr_authors: ["bot[bot]"], ', '')).join()).toMatch(/pr_authors: non-empty list required/);
    expect(errs(ok.replace('pr_authors: ["bot[bot]"]', 'pr_authors: []')).join()).toMatch(/pr_authors: non-empty list required/);
    expect(errs(ok.replace('    request:', '    #request:')).join()).toMatch(/request: required for a ci_failure trigger/);
    expect(errs(ok.replace('$trigger.ci_failure.head_sha', '$trigger.ci_failure.nope')).join()).toMatch(/unknown variable/);
    expect(errs(ok.replace("skip_preexisting: true", "dedup: 2h")).join()).toMatch(/dedup/);
    expect(errs(`  a:\n    trigger: {merge_conflict: {pr_authors: [x], skip_preexisting: true}}\n    prompt: hi\n    request: hi\n`).join()).toMatch(/unknown key 'skip_preexisting'/);
    expect(errs(`  a:\n    trigger: {review: {pr_authors: [x]}}\n    prompt: hi\n    request: hi\n`).join()).toMatch(/reviewers: non-empty list required/);
    expect(errs(`  a:\n    trigger: {comment: {}}\n    prompt: hi\n    request: hi\n`).join()).toMatch(/request: only valid with/);
    // Free text is never a trusted source for a repo, but the event's repo is.
    expect(errs(ok.replace('$trigger.ci_failure.repo', '$trigger.ci_failure.conclusion')).join()).toMatch(/not a trusted source/);
  });

  it('validates schedule job agents', () => {
    const ok = `  j:
    trigger: {schedule: {cron: '0 7 * * *'}}
    job: cleanup-data-branches
    concurrency: grp
    secrets: [DATA_REPO_TOKEN]
    settings: {n: 3, flag: true}
`;
    expect(errs(ok)).toEqual([]);
    expect(errs(ok.replace('job: cleanup-data-branches', 'job: rm-rf')).join()).toMatch(/job: must be one of/);
    // A schedule agent without `job:` is an LLM session and needs the prompt
    // rules (here: it has none of prompt|prompt_file but keeps job-only keys).
    expect(errs(ok.replace('    job: cleanup-data-branches\n', '')).join()).toMatch(/prompt\|prompt_file/);
    expect(errs(ok + '    prompt: hi\n').join()).toMatch(/prompt: not allowed on a job agent/);
    expect(errs(ok.replace("'0 7 * * *'", "'0 7 *'")).join()).toMatch(/5-field cron/);
    expect(errs(ok.replace('{n: 3, flag: true}', '{n: [1]}')).join()).toMatch(/settings.n: must be a scalar/);
    expect(errs(`  a:\n    trigger: {manual: {}}\n    prompt: hi\n    job: update-model-list\n`).join()).toMatch(/job: only valid with a schedule trigger/);
    expect(errs(ok.replace('agents:', '') + `  k:\n    trigger: {schedule: {cron: '0 7 * * *'}}\n    job: update-model-list\n`).join()).toMatch(/ambiguous trigger/);
    // A job takes no project pick.
    expect(errs(ok.replace("{cron: '0 7 * * *'}", "{cron: '0 7 * * *', projects: [proj]}")).join()).toMatch(/projects: only valid on a scheduled LLM agent/);
  });

  it('validates scheduled LLM agents (prompt + projects pick, read-only)', () => {
    const ok = `  s:
    trigger:
      schedule:
        cron: '15 9 * * *'
        projects: [proj, data]
    access:
      repos:
        - { name: \$trigger.schedule.project, scope: read }
    prompt: 'audit \$repo (picked: \$trigger.schedule.project)'
    request: 'Repository to audit today: \$repo.'
    concurrency: grp
    secrets: [TG_BOT_TOKEN]
`;
    expect(errs(ok)).toEqual([]);
    // Default-deny: every pickable project must be a declared alias.
    expect(errs(ok.replace('[proj, data]', '[proj, ghost]')).join()).toMatch(/undefined repo alias 'ghost'/);
    expect(errs(ok.replace('[proj, data]', '[]')).join()).toMatch(/projects: non-empty list/);
    // The pick itself is always read-only, and a schedule agent never gets '*'
    // or a repo outside `repos:`.
    expect(errs(ok.replace('scope: read', 'scope: read/write')).join()).toMatch(/must be read-only/);
    expect(errs(ok.replace('$trigger.schedule.project', "'*'")).join()).toMatch(/'\*' is not allowed on a schedule agent/);
    expect(errs(ok.replace('$trigger.schedule.project', 'Acme/other')).join()).toMatch(/may only reach aliases declared in 'repos:'/);
    // $trigger.schedule.project exists only when the trigger declares projects.
    expect(errs(ok.replace('        projects: [proj, data]\n', '')).join()).toMatch(/unknown variable/);
    expect(errs(ok.replace('$repo.', '$trigger.schedule.nope.')).join()).toMatch(/unknown variable/);
  });

  it('flags ambiguous triggers', () => {
    const e = errs(`  a:\n    trigger: {comment: {verb: go}}\n    prompt: hi\n  b:\n    trigger: {comment: {verb: GO}}\n    prompt: hi\n`);
    expect(e.join()).toMatch(/ambiguous trigger/);
  });
});

describe('trigger matching and resolution', () => {
  const spec = loadSpec(rootText).spec;
  const commit = (over = {}) => ({
    kind: 'commit', repo: 'TheDeepestSpace/specage-data', branch: 'specages/specage/spec',
    author: 'specage-app[bot]', sha: 'abc', ...over,
  });

  it('captures branch segments', () => {
    const { re } = branchPattern('specages/@project/spec');
    expect(re.exec('specages/foo/spec').groups.project).toBe('foo');
    expect(re.exec('specages/foo/bar/spec')).toBeNull();
  });

  it('routes a spec push to the planner with captures and scoped access', () => {
    const r = explain(spec, commit());
    expect(r.matched).toBe(true);
    expect(r.agent).toBe('specage_planner');
    expect(r.access).toEqual([
      { repo: 'TheDeepestSpace/specage', scope: 'read/write' },
      { repo: 'TheDeepestSpace/specage-data', scope: 'read/write' },
    ]);
    expect(r.prompt_file.repo).toBe('TheDeepestSpace/specage');
    expect(r.prompt_pinned).toBe(false);
    expect(accessAllows(r, 'TheDeepestSpace/specage', 'write')).toBe(true);
    expect(accessAllows(r, 'TheDeepestSpace/specage-data', 'write')).toBe(true);
    expect(accessAllows(r, 'TheDeepestSpace/other')).toBe(false);
  });

  it('ignores commits by other authors (loop avoidance), other repos and branches', () => {
    expect(explain(spec, commit({ author: 'mallory' })).matched).toBe(false);
    expect(explain(spec, commit({ repo: 'evil/specage-data' })).matched).toBe(false);
    expect(explain(spec, commit({ branch: 'specages/specage/trail' })).matched).toBe(false);
  });

  it('routes the review branch to the reviewer only for the bot author', () => {
    const e = commit({ branch: 'specages/specage/review', author: 'the-intern-bot[bot]' });
    expect(route(spec, e).name).toBe('specage_reviewer');
    expect(explain(spec, { ...e, author: 'specage-app[bot]' }).matched).toBe(false);
  });

  it('denies a project capture that is not a declared repo alias', () => {
    const r = explain(spec, commit({ branch: 'specages/unknown/spec' }));
    expect(r.matched).toBe(false);
    expect(r.reason).toMatch(/resolved to nothing|not a valid owner\/repo/);
  });

  it('parses comment verb and declared params; default otherwise', () => {
    const ev = body => ({ kind: 'comment', repo: 'TheDeepestSpace/the-intern', author: 'u', on: 'issue', issue_number: 7, body });
    const r = explain(spec, ev('@the-intern-bot backend=codex model=gpt-x fix it'));
    expect(r).toMatchObject({ matched: true, agent: 'default', backend: 'codex', model: 'gpt-x', effort: 'default', timeout_seconds: 21600 });
    expect(r.access).toEqual([{ repo: 'TheDeepestSpace/the-intern', scope: 'read/write' }]);
    expect(r.prompt).toMatch(/^You are @the-intern-bot working on repository TheDeepestSpace\/the-intern, issue\/PR #7\.\nYou have access to the GitHub CLI/);
    expect(explain(spec, ev('@the-intern-bot')).backend).toBe('claude');
    expect(explain(spec, ev('please @the-intern-bot codex fix it')).backend).toBe('codex');
    expect(explain(spec, ev('@the-intern-bot fix it model=x')).params).toEqual({});
    expect(explain(spec, ev('hey, no mention')).matched).toBe(false);
    expect(explain(spec, ev('@the-intern-botx hi')).matched).toBe(false);
  });

  it('denies owners outside the allowlist', () => {
    const r = explain(spec, { kind: 'comment', repo: 'evil/repo', author: 'u', on: 'issue', issue_number: 1, body: '@the-intern-bot fix' });
    expect(r.matched).toBe(false);
    expect(r.reason).toMatch(/not allowlisted/);
  });

  it('validates manual parameters and resolves repo from them', () => {
    const ev = parameters => ({ kind: 'manual', agent: 'specage_implementer', parameters });
    const ok = explain(spec, ev({ repo: 'TheDeepestSpace/specage', issue_number: 3 }));
    expect(ok.matched).toBe(true);
    expect(ok.prompt).toMatch(/Implement TheDeepestSpace\/specage#3/);
    expect(explain(spec, ev({ repo: 'TheDeepestSpace/specage', issue_number: '3' })).reason).toMatch(/integer/);
    expect(explain(spec, ev({ repo: 'evil/x', issue_number: 3 })).reason).toMatch(/not allowlisted/);
    expect(explain(spec, ev({ repo: 'TheDeepestSpace/specage', issue_number: 3, extra: 1 })).reason).toMatch(/unknown parameter/);
  });

  it('matches telegram messages, taking backend= from the text', () => {
    const ev = body => ({ kind: 'telegram', chat_id: 1, message_id: 2, body });
    const r = explain(spec, ev('hello backend=codex'));
    expect(r.matched).toBe(true);
    expect(r.agent).toBe('telegram');
    expect(r.backend).toBe('codex');
    expect(explain(spec, ev('hello')).backend).toBe('claude');
    expect(r.access).toEqual([{ repo: '*', scope: 'read/write' }]);
  });

  it('reports ambiguity at runtime instead of guessing', () => {
    const s = loadSpec(`${BASE}  a:\n    trigger: {issue: {events: [opened]}}\n    prompt: hi\n  b:\n    trigger: {issue: {events: [opened]}}\n    prompt: hi\n`).spec;
    expect(explain(s, { kind: 'issue', repo: 'Acme/x', author: 'u', action: 'opened', number: 1 }).reason).toMatch(/ambiguous/);
  });

  it('picks a scheduled project deterministically from the date, read-only', () => {
    const projects = spec.agents.security_researcher.trigger.schedule.projects;
    const day = explain(spec, { kind: 'schedule', agent: 'security_researcher', date: '2026-12-12' });
    expect(day.matched).toBe(true);
    const alias = projects.find(p => spec.repos[p] === day.access[0].repo);
    expect(alias).toBeDefined();
    expect(day.access).toEqual([{ repo: spec.repos[alias], scope: 'read' }]);
    expect(day.request).toContain(day.access[0].repo);
    // Same date, same pick (stateless; re-runs audit the same repo).
    expect(explain(spec, { kind: 'schedule', agent: 'security_researcher', date: '2026-12-12' }).access).toEqual(day.access);
    expect(accessAllows(day, day.access[0].repo, 'write')).toBe(false);
    expect(accessAllows(day, 'TheDeepestSpace/the-intern-data')).toBe(false);
  });

  it('takes a schedule project override only from the listed projects', () => {
    const byAlias = explain(spec, { kind: 'schedule', agent: 'security_researcher', project: 'specage' });
    expect(byAlias.access).toEqual([{ repo: 'TheDeepestSpace/specage', scope: 'read' }]);
    const byRepo = explain(spec, { kind: 'schedule', agent: 'security_researcher', project: 'TheDeepestSpace/specage' });
    expect(byRepo.access).toEqual(byAlias.access);
    const bad = explain(spec, { kind: 'schedule', agent: 'security_researcher', project: 'TheDeepestSpace/the-intern-data' });
    expect(bad.matched).toBe(false);
    expect(bad.reason).toMatch(/not in trigger.schedule.projects/);
    // Job agents keep matching with no pick.
    expect(explain(spec, { kind: 'schedule', agent: 'nightly_crawl', date: '2026-12-12' }).matched).toBe(true);
  });

  it('applies pr/issue label filters and agent overrides of defaults', () => {
    const s = loadSpec(`${BASE}  a:\n    trigger: {pull_request: {events: [opened], labels: [review]}}\n    timeout: 5m\n    prompt: look at $repo#$issue_number\n`).spec;
    const ev = labels => ({ kind: 'pull_request', repo: 'Acme/x', author: 'u', action: 'opened', number: 4, labels });
    expect(explain(s, ev([])).matched).toBe(false);
    expect(explain(s, ev(['review']))).toMatchObject({ matched: true, timeout_seconds: 300, prompt: 'look at Acme/x#4' });
  });
});

describe('cutover behaviours (issue #273)', () => {
  const spec = loadSpec(rootText).spec;
  const comment = (body, over = {}) => ({ kind: 'comment', repo: 'TheDeepestSpace/the-intern', author: 'u', on: 'issue', issue_number: 7, body, ...over });

  it('strips every mention and the leading declared tokens into `text`, like parse-trigger.js did', () => {
    expect(explain(spec, comment('hey @the-intern-bot please help')).text).toBe('hey please help');
    const r = explain(spec, comment('@the-intern-bot codex model=gpt-x effort=high fix the -c model="sol" flag'));
    expect(r.params).toEqual({ backend: 'codex', model: 'gpt-x', effort: 'high' });
    expect(r.text).toBe('fix the -c model="sol" flag');
    // An undeclared key=value ends the control-token run and stays prompt text.
    expect(explain(spec, comment('@the-intern-bot foo=1 model=x do it')).text).toBe('foo=1 model=x do it');
    expect(explain(spec, comment('@the-intern-bot')).text).toBe('');
  });

  it('matches inline review-thread comments and implicit mentions (bot-authored thread, system events)', () => {
    expect(explain(spec, comment('@the-intern-bot x', { on: 'review_thread' })).matched).toBe(true);
    expect(explain(spec, comment('sounds good, go ahead')).matched).toBe(false);
    const r = explain(spec, comment('sounds good, go ahead backend=codex', { implicit: true }));
    expect(r.matched).toBe(true);
    expect(r.text).toBe('sounds good, go ahead backend=codex');
    expect(r.backend).toBe('claude');
    expect(explain(spec, comment('backend=codex go', { implicit: true })).backend).toBe('codex');
  });

  it('no longer special-cases specage=true (replaced by dispatch_agent); `when` still needs a boolean param', () => {
    const r = explain(spec, comment('@the-intern-bot specage=true implement'));
    expect(r.access).toEqual([{ repo: 'TheDeepestSpace/the-intern', scope: 'read/write' }]);
    expect(r.text).toBe('specage=true implement');
    expect(errs(`  a:\n    trigger: {comment: {params: {x: string}}}\n    access: {repos: [{name: data, scope: read, when: $trigger.comment.param.x}]}\n    prompt: hi\n`).join()).toMatch(/boolean param/);
    expect(errs(`  a:\n    trigger: {comment: {params: {x: boolean}}}\n    access: {repos: [{name: data, scope: read, when: $trigger.comment.param.x}]}\n    prompt: hi\n`)).toEqual([]);
  });

  it('takes backend/model/effort from anywhere in a telegram message and strips them', () => {
    const r = explain(spec, { kind: 'telegram', chat_id: 1, message_id: 2, body: 'please model=opus do it effort=high' });
    expect(r).toMatchObject({ backend: 'claude', model: 'opus', effort: 'high', timeout_seconds: 21600, text: 'please do it' });
  });

  it('resolves prompt files and validates prompt_file.ref vars', () => {
    const r = explain(spec, { kind: 'commit', repo: 'TheDeepestSpace/specage-data', branch: 'specages/specage/spec', author: 'specage-app[bot]', sha: 'abc' });
    expect(r.prompt_file).toEqual({ repo: 'TheDeepestSpace/specage', ref: null, path: 'protocol/PROTOCOL.md' });
    expect(r.actions.map((a) => a.name)).toEqual([
      'dispatch agent to implement issue',
      'dispatch agent to fix CI on existing PR',
      'dispatch agent to fix merge conflicts on existing PR',
      'dispatch agent to re-review existing PR',
    ]);
    expect(r.actions[0]).toEqual({ name: 'dispatch agent to implement issue', parameters: { issue_number: 'integer' }, kind: 'dispatch_agent' });
    const pinned = loadSpec(`${BASE}  a:\n    trigger: {commit: {repo: data, branch: x/@p, author: b}}\n    access: {repos: [{name: data, scope: read}]}\n    prompt_file: {repo: data, ref: $trigger.commit.sha, path: P.md}\n`).spec;
    const e = explain(pinned, { kind: 'commit', repo: 'Acme/data', branch: 'x/y', author: 'b', sha: 'deadbeef' });
    expect(e.prompt_file.ref).toBe('deadbeef');
    expect(e.prompt_pinned).toBe(true);
    expect(errs(`  a:\n    trigger: {commit: {repo: data, branch: x, author: b}}\n    access: {repos: [{name: data, scope: read}]}\n    prompt_file: {repo: data, ref: $trigger.commit.author, path: P.md}\n`).join()).toMatch(/not a trusted source for a ref/);
  });

  it('executes dispatch_agent actions with typed, access-checked parameters', () => {
    const match = route(spec, { kind: 'commit', repo: 'TheDeepestSpace/specage-data', branch: 'specages/specage/spec', author: 'specage-app[bot]', sha: 'abc' }).match;
    expect(resolveAction(spec, 'specage_planner', match, 'dispatch agent to implement issue', { issue_number: 12 })).toEqual({
      kind: 'dispatch_agent', agent: 'specage_implementer', parameters: { repo: 'TheDeepestSpace/specage', issue_number: 12 },
    });
    expect(() => resolveAction(spec, 'specage_planner', match, 'dispatch agent to implement issue', { issue_number: '12' })).toThrow(/integer/);
    expect(() => resolveAction(spec, 'specage_planner', match, 'dispatch agent to implement issue', { issue_number: 1, x: 2 })).toThrow(/unknown parameter/);
    expect(() => resolveAction(spec, 'specage_planner', match, 'nope', {})).toThrow(/no action 'nope'/);
    expect(() => resolveAction(spec, 'specage_reviewer', match, 'dispatch agent to implement issue', {})).toThrow(/no action/);
  });

  it('normalizes GitHub webhook payloads consistently for the worker and the workflows', () => {
    const bot = 'the-intern-bot[bot]';
    const ic = eventFromWebhook(spec, 'issue_comment', {
      repository: { full_name: 'A/b' }, comment: { user: { login: 'alice' }, body: 'hi' }, issue: { number: 4, user: { login: bot }, pull_request: {} },
    });
    expect(ic).toMatchObject({ kind: 'comment', repo: 'A/b', author: 'alice', on: 'pr', issue_number: 4, body: 'hi', implicit: true });
    expect(eventFromWebhook(spec, 'issue_comment', { comment: { user: { login: bot }, body: 'x' }, issue: { number: 4, user: { login: bot } } }).implicit).toBe(false);
    expect(eventFromWebhook(spec, 'pull_request_review_comment', {
      repository: { full_name: 'A/b' }, comment: { id: 9, user: { login: 'a' }, body: 'x' }, pull_request: { number: 2, user: { login: 'z' } },
    })).toMatchObject({ on: 'review_thread', comment_id: 9, issue_number: 2, implicit: false });
    expect(eventFromWebhook(spec, 'push', {
      ref: 'refs/heads/specages/p/spec', after: 'abc', sender: { login: 's' }, repository: { full_name: 'A/d' },
      head_commit: { message: 'm' }, commits: [{ added: ['x'], modified: ['y'] }, { removed: ['x'] }],
    })).toEqual({ kind: 'commit', repo: 'A/d', author: 's', branch: 'specages/p/spec', sha: 'abc', deleted: false, message: 'm', paths: ['x', 'y'], commits: [{ message: '', paths: ['x', 'y'] }, { message: '', paths: ['x'] }] });
    expect(eventFromWebhook(spec, 'push', { ref: 'refs/tags/v1' })).toBeNull();
    expect(eventFromWebhook(spec, 'push', { ref: 'refs/heads/b', after: '0'.repeat(40), deleted: true }).deleted).toBe(true);
    expect(eventFromWebhook(spec, 'star', {})).toBeNull();
    expect(eventFromTelegram({ chat: { id: 1 }, message_id: 2, caption: 'c' })).toEqual({ kind: 'telegram', chat_id: 1, message_id: 2, body: 'c' });
  });
});

describe('relays', () => {
  it('rejects a relay without an author or workflow', () => {
    const raw = JSON.parse(JSON.stringify(loadSpec(fs.readFileSync(ROOT_FILE, 'utf8')).spec));
    raw.relays = { r: { repo: 'specage_data', branch: 'b', paths: ['x'] } };
    expect(loadSpecObject(raw).errors.join()).toMatch(/relays\.r\.author|relays\.r\.workflow/);
  });
});

describe('ci_failure trigger: head_branch route', () => {
  const AGENTS = `
  plain:
    trigger: { ci_failure: { pr_authors: [bot] } }
    access: { repos: [{ name: $trigger.ci_failure.repo, scope: read/write }] }
    prompt: hi
    request: fix
  routed:
    trigger: { ci_failure: { pr_authors: [bot], head_branch: 'specage/*' } }
    access: { repos: [{ name: $trigger.ci_failure.repo, scope: read/write }] }
    prompt: hi
    request: fix
`;
  const ev = (o = {}) => ({ kind: 'ci_failure', repo: 'Acme/proj', author: '', number: 3, pr_author: 'bot', conclusion: 'failure', head_sha: 'abc', html_url: '', head_ref: 'specage/x', ...o });
  const s = () => { const r = load(AGENTS); expect(r.errors).toEqual([]); return { ...r.spec, bot: 'bot' }; };
  it('routes specage/* to the routed agent, everything else to plain', () => {
    expect(route(s(), ev()).name).toBe('routed');
    expect(route(s(), ev({ head_ref: 'feature/x' })).name).toBe('plain');
    expect(route(s(), ev({ head_ref: '' })).name).toBe('plain');
  });
  it('rejects head_branch on review triggers (allowed on ci_failure and merge_conflict)', () => {
    expect(errs(`  a:\n    trigger: {review: {pr_authors: [x], reviewers: [y], head_branch: 'a/*'}}\n    prompt: hi\n    request: hi\n`).join()).toMatch(/head_branch/);
  });
});

describe('comment trigger: head_branch route', () => {
  const AGENTS = `
  default:
    trigger: { comment: { verb: '*', on: [issue, pr, review_thread] } }
    access: { repos: [{ name: $trigger.comment.repo, scope: read/write }] }
    prompt: hi $repo
  routed:
    trigger: { comment: { verb: '*', on: [pr, review_thread], head_branch: 'specage/*', max_attempts: 3 } }
    access: { repos: [{ name: $trigger.comment.repo, scope: read/write }] }
    prompt: routed $repo
`;
  const spec = () => load(AGENTS);
  const ev = (o = {}) => ({ kind: 'comment', repo: 'Acme/proj', author: 'alice', on: 'pr', issue_number: 3, body: '@bot go', implicit: false, head_ref: 'specage/x', review_state: '', ...o });
  const spec2 = () => { const r = spec(); expect(r.errors).toEqual([]); return { ...r.spec, bot: 'bot' }; };

  it('glob match picks the routed agent over the catch-all', () => {
    expect(route(spec2(), ev()).name).toBe('routed');
  });
  it('other branches (and issues) fall back to default', () => {
    expect(route(spec2(), ev({ head_ref: 'feature/x' })).name).toBe('default');
    expect(route(spec2(), ev({ head_ref: '' })).name).toBe('default');
    expect(route(spec2(), ev({ on: 'issue', head_ref: '' })).name).toBe('default');
  });
  it('glob does not cross slashes', () => {
    expect(route(spec2(), ev({ head_ref: 'specage/a/b' })).name).toBe('default');
  });
  it('implicit thread replies do not fire the routed agent; changes_requested does', () => {
    const s = spec2();
    expect(route(s, ev({ body: 'status update', implicit: true })).name).toBe('default');
    expect(route(s, ev({ body: '', implicit: false, review_state: 'changes_requested' })).name).toBe('routed');
    expect(route(s, ev({ body: 'lgtm', review_state: 'approved' }))).toBeNull();
  });
  it('validates head_branch / max_attempts', () => {
    expect(errs(`
  a:
    trigger: { comment: { verb: '*', max_attempts: 2 } }
    access: { repos: [{ name: $trigger.comment.repo, scope: read }] }
    prompt: x
`).join('\n')).toMatch(/max_attempts/);
    expect(errs(`
  a:
    trigger: { comment: { verb: '*', head_branch: 5 } }
    access: { repos: [{ name: $trigger.comment.repo, scope: read }] }
    prompt: x
`).join('\n')).toMatch(/head_branch/);
  });
  it('eventFromWebhook takes the head ref from the payload or the worker-fetched one', () => {
    const s = spec2();
    const review = { action: 'submitted', review: { user: { login: 'a' }, body: '', state: 'CHANGES_REQUESTED' }, pull_request: { number: 3, user: { login: 'b' }, head: { ref: 'specage/y' } }, repository: { full_name: 'Acme/proj' } };
    expect(eventFromWebhook(s, 'pull_request_review', review)).toMatchObject({ head_ref: 'specage/y', review_state: 'changes_requested' });
    const ic = { comment: { user: { login: 'a' }, body: 'x' }, issue: { number: 3, pull_request: {} }, repository: { full_name: 'Acme/proj' } };
    expect(eventFromWebhook(s, 'issue_comment', ic, { head_ref: 'specage/z' }).head_ref).toBe('specage/z');
  });
});

describe('specage routes can request a re-review after pushing', () => {
  const raw = YAML.parse(rootText).agents;
  for (const name of ['specage_pr', 'ci_fixer_specage', 'conflict_fixer_specage']) {
    it(`${name} has write access to the specage data repo (review request is in the shared assemble-prompt block)`, () => {
      expect(raw[name].access.repos).toContainEqual({ name: 'specage_data', scope: 'read/write' });
      expect(raw[name].request || '').not.toMatch(/Re-request review/);
    });
  }
  it('specage_pr routes comments on specage/* PR heads', () => {
    expect(raw.specage_pr.trigger.comment.head_branch).toBe('specage/*');
  });
});

describe('owner-gated secrets (issue #345)', () => {
  const spec = loadSpec(rootText).spec;
  const OWNER = { login: 'TheDeepestSpace', id: 11333378 };
  const comment = (body, over = {}) => ({
    kind: 'comment', repo: 'TheDeepestSpace/the-intern', author: OWNER.login, on: 'issue', issue_number: 7, body,
    action: 'created', author_id: OWNER.id, author_type: 'User', sender_id: OWNER.id, ...over,
  });

  it('checked-in agentic.yaml configures the owner identity', () => {
    expect(spec.owner).toEqual({ login: 'TheDeepestSpace', id: 11333378 });
  });

  it('validates the owner block', () => {
    const withOwner = owner => loadSpec(`version: 1\nowner: ${owner}\nagents:\n  a:\n    trigger: {manual: {}}\n    prompt: hi\n`).errors;
    expect(withOwner('{login: x, id: 1}')).toEqual([]);
    expect(withOwner('{login: x}').join()).toMatch(/owner\.id/);
    expect(withOwner('{login: x, id: -4}').join()).toMatch(/owner\.id/);
    expect(withOwner('{login: x, id: 1, extra: y}').join()).toMatch(/unknown key 'extra'/);
    expect(withOwner('nope').join()).toMatch(/owner: must be a map/);
    expect(withOwner("{login: 'bad login!', id: 1}").join()).toMatch(/owner\.login/);
  });

  it('rejects declaring a param named secrets (reserved token)', () => {
    expect(errs(`  a:\n    trigger: {comment: {verb: go, params: {secrets: string}}}\n    prompt: hi\n`).join()).toMatch(/reserved name/);
    expect(errs(`  a:\n    trigger: {telegram: {params: {secrets: string}}}\n    prompt: hi\n`).join()).toMatch(/reserved name/);
  });

  it('parses leading secrets= as a reserved token: stripped from text, never a param', () => {
    const hit = route(spec, comment('@the-intern-bot secrets=FLY_API_TOKEN,OTHER backend=codex fix it'));
    expect(hit.name).toBe('default');
    expect(hit.match.values.secrets_request).toBe('FLY_API_TOKEN,OTHER');
    expect(hit.match.values.params).toEqual({ backend: 'codex' });
    expect(hit.match.values.text).toBe('fix it');
  });

  it('leaves a non-leading secrets= token as plain request text (never authorized)', () => {
    const hit = route(spec, comment('@the-intern-bot fix it secrets=FLY_API_TOKEN'));
    expect(hit.match.values.secrets_request).toBeUndefined();
    expect(hit.match.values.text).toBe('fix it secrets=FLY_API_TOKEN');
  });

  it('grants the configured owner on a freshly created comment, deduped and trimmed', () => {
    expect(authorizeSecrets(spec, comment('x'), 'FLY_API_TOKEN, OTHER,FLY_API_TOKEN'))
      .toEqual({ names: ['FLY_API_TOKEN', 'OTHER'], denied: null });
  });

  it('accepts a submitted review (pull_request_review has no created action)', () => {
    expect(authorizeSecrets(spec, comment('x', { action: 'submitted' }), 'FLY_API_TOKEN').denied).toBeNull();
  });

  it('denies the bot and any other non-owner identity by numeric id, login and sender', () => {
    const bot = comment('x', { author: 'the-intern-bot[bot]', author_id: 308992161, author_type: 'Bot', sender_id: 308992161 });
    expect(authorizeSecrets(spec, bot, 'FLY_API_TOKEN').denied).toMatch(/not a human user/);
    // Right login, wrong id: a renamed/reused login never passes.
    expect(authorizeSecrets(spec, comment('x', { author_id: 999 }), 'FLY_API_TOKEN').denied).toMatch(/not the configured owner/);
    expect(authorizeSecrets(spec, comment('x', { author_id: null }), 'FLY_API_TOKEN').denied).toMatch(/not the configured owner/);
    expect(authorizeSecrets(spec, comment('x', { author: 'SomeoneElse' }), 'FLY_API_TOKEN').denied).toMatch(/login does not match/);
    expect(authorizeSecrets(spec, comment('x', { sender_id: 999 }), 'FLY_API_TOKEN').denied).toMatch(/sender is not the configured owner/);
  });

  it('denies edited comments and events with no action at all', () => {
    expect(authorizeSecrets(spec, comment('x', { action: 'edited' }), 'FLY_API_TOKEN').denied).toMatch(/never edits/);
    expect(authorizeSecrets(spec, comment('x', { action: '' }), 'FLY_API_TOKEN').denied).toMatch(/never edits/);
  });

  it('denies non-comment events even for the owner', () => {
    expect(authorizeSecrets(spec, { ...comment('x'), kind: 'telegram' }, 'FLY_API_TOKEN').denied).toMatch(/only be requested from a comment/);
  });

  it('denies bad names, forbidden names, too many names and empty requests outright', () => {
    expect(authorizeSecrets(spec, comment('x'), 'bad-name').denied).toMatch(/not a valid secret name/);
    expect(authorizeSecrets(spec, comment('x'), 'lower_case,_deploy').names).toEqual(['LOWER_CASE', '_DEPLOY']);
    expect(authorizeSecrets(spec, comment('x'), 'A;rm').denied).toMatch(/not a valid secret name/);
    expect(authorizeSecrets(spec, comment('x'), 'GITHUB_TOKEN').denied).toMatch(/never be injected/);
    expect(authorizeSecrets(spec, comment('x'), 'OK,GITHUB_TOKEN').denied).toMatch(/never be injected/);
    expect(authorizeSecrets(spec, comment('x'), '').denied).toMatch(/no secret names/);
    const many = Array.from({ length: 21 }, (_, i) => `S_${i}`).join(',');
    expect(authorizeSecrets(spec, comment('x'), many).denied).toMatch(/more than 20/);
  });

  it('denies everything when no owner is configured', () => {
    const s = loadSpec(`${BASE}  a:\n    trigger: {manual: {}}\n    prompt: hi\n`).spec;
    expect(authorizeSecrets(s, comment('x'), 'FLY_API_TOKEN').denied).toMatch(/no owner identity/);
  });

  it('a dispatch_agent request may not carry a secrets field at all', () => {
    const ev = eventFromDispatch('specage-app[bot]', JSON.stringify({
      prompt: 'TheDeepestSpace/specage:prompts/plan.md@main', secrets: 'FLY_API_TOKEN',
    }));
    const hit = route(spec, ev);
    expect(hit.match.error).toMatch(/unknown field 'secrets'/);
  });

  it('eventFromWebhook carries the author identity facts straight from the payload', () => {
    const ev = eventFromWebhook(spec, 'issue_comment', {
      action: 'created',
      repository: { full_name: 'TheDeepestSpace/the-intern' },
      issue: { number: 7, user: { login: 'bob' } },
      comment: { user: { login: OWNER.login, id: OWNER.id, type: 'User' }, body: '@the-intern-bot secrets=A_B go' },
      sender: { login: OWNER.login, id: OWNER.id, type: 'User' },
    });
    expect(ev).toMatchObject({ action: 'created', author_id: OWNER.id, author_type: 'User', sender_id: OWNER.id });
    const noIds = eventFromWebhook(spec, 'issue_comment', {
      repository: { full_name: 'TheDeepestSpace/the-intern' },
      issue: { number: 7, user: { login: 'bob' } },
      comment: { user: { login: 'a' }, body: 'x' },
    });
    expect(noIds).toMatchObject({ action: '', author_id: null, author_type: '', sender_id: null });
    });
  });

describe('save_report', () => {
  const sched = extra => `
  r:
    trigger: { schedule: { cron: '0 1 * * *' } }
    access: { repos: [{ name: proj, scope: read }] }
    prompt: hi
    request: go
    concurrency: r
${extra}`;
  it('accepts a branch name on a scheduled LLM agent', () => {
    expect(errs(sched('    save_report: my-reports'))).toEqual([]);
  });
  it('rejects a bad branch name', () => {
    expect(errs(sched('    save_report: Bad Branch')).join('\n')).toMatch(/save_report: must be a branch name/);
  });
  it('rejects it on a non-schedule agent', () => {
    const e = errs(`
  c:
    trigger: { comment: { verb: '*', on: [issue] } }
    access: { repos: [{ name: proj, scope: read }] }
    prompt: hi
    save_report: x
`);
    expect(e.join('\n')).toMatch(/save_report: only valid on a scheduled LLM agent/);
  });
});

describe('auto-reviewer config and routing', () => {
  const spec = loadSpec(rootText).spec;
  const ev = (o = {}) => ({ kind: 'comment', repo: 'TheDeepestSpace/the-intern', author: 'TheDeepestSpace', on: 'pr', issue_number: 3, body: '@the-intern-bot review', implicit: false, head_ref: 'feat/x', review_state: '', ...o });

  it('an explicit `@bot review` from the owner routes to reviewer_manual, not the catch-all', () => {
    expect(route(spec, ev()).name).toBe('reviewer_manual');
    expect(route(spec, ev({ body: '@the-intern-bot review backend=claude' })).match.values.params).toEqual({ backend: 'claude' });
  });
  it('other mentions, and `review` from anyone else, still go to default', () => {
    expect(route(spec, ev({ body: '@the-intern-bot please review this' })).name).toBe('default');
    expect(route(spec, ev({ author: 'mallory' })).name).toBe('default');
  });
  it('reviewers get read access and the review token permissions only', () => {
    for (const name of ['reviewer', 'reviewer_manual']) {
      const a = spec.agents[name];
      expect(a.access.repos.every((r) => r.scope === 'read')).toBe(true);
      expect(a.permissions).toEqual({ contents: 'read', pull_requests: 'write', issues: 'write', checks: 'write' });
    }
  });
  it('configures the other-backend mapping, round limit and covered repos', () => {
    expect(spec.review.max_rounds).toBe(3);
    expect(spec.review.reviewers.claude.backend).toBe('codex');
    expect(spec.review.reviewers.codex.backend).toBe('claude');
  });
  it('validates the review block', () => {
    const bad = (review) => loadSpec(`${BASE}  a:\n    trigger: { manual: { parameters: {} } }\n    prompt: x\n`.replace('agents:\n', `review: ${JSON.stringify(review)}\nagents:\n`)).errors;
    expect(bad({ max_rounds: 0 })).toContain('review.max_rounds: integer 1-10');
    expect(bad({ repos: ['nope'] })).toContain("review.repos: undefined repo alias 'nope'");
    expect(bad({ reviewers: { claude: { backend: 'gpt' } } }).join()).toContain('review.reviewers.claude.backend');
    expect(bad({ reviewers: { bogus: { backend: 'codex' } } }).join()).toContain('author backend');
    expect(bad({ nope: 1 }).join()).toContain('nope');
    expect(bad({ max_rounds: 2, repos: ['proj'], reviewers: { claude: { backend: 'codex', model: 'gpt-5' } } })).toEqual([]);
  });
  it('rejects contents:write permissions on a read-only access list', () => {
    const e = errs(`  a:\n    trigger: { manual: { parameters: {} } }\n    access: { repos: [{ name: proj, scope: read }] }\n    permissions: { contents: write }\n    prompt: x\n`);
    expect(e.join()).toContain('contradicts a read-only access list');
  });
});
