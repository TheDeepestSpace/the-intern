import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { main, resolve } from '../resolve-agent.js';

// Parity tests, one per trigger type (issue #273): the same events the worker
// forwards (or a workflow_dispatch) resolve to the same agent, scope, settings
// and request text the pre-agentic.yaml scripts produced.
const INTERN = 'TheDeepestSpace/the-intern';
const DATA = 'TheDeepestSpace/specage-data';
const SPECAGE = 'TheDeepestSpace/specage';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-agent-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(eventName, event, extra = {}) {
  const eventPath = path.join(dir, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify(event));
  const env = {
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: path.join(dir, 'out.txt'),
    CLEAN_PROMPT_FILE: path.join(dir, 'clean_prompt.txt'),
    AGENT_FILE: path.join(dir, 'agent.json'),
    ...extra,
  };
  const log = console.log;
  console.log = () => {};
  try {
    const outputs = main(env);
    return {
      outputs,
      text: fs.readFileSync(env.CLEAN_PROMPT_FILE, 'utf8'),
      agent: JSON.parse(fs.readFileSync(env.AGENT_FILE, 'utf8')),
      githubOutput: fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'),
    };
  } finally {
    console.log = log;
  }
}

const dispatch = (type, client_payload) => ({ action: type, client_payload });

describe('comment trigger (issue_comment)', () => {
  it('resolves the default agent, params, scope and request text', () => {
    const { outputs, text, agent, githubOutput } = run('repository_dispatch', dispatch('issue_comment', {
      agent: 'default',
      raw: {
        installation: { id: 4242 },
        repository: { full_name: INTERN },
        issue: { number: 7, user: { login: 'bob' } },
        comment: { user: { login: 'alice' }, body: '@the-intern-bot backend=codex model=gpt-x please help' },
      },
    }));
    expect(outputs).toMatchObject({
      agent: 'default', target_repo: INTERN, issue_number: '7', installation_id: '4242', backend: 'codex',
      backend_explicit: 'true', model: 'gpt-x', effort: 'default', timeout_minutes: 360, event_type: 'issue_comment',
      comment_id: '', prompt_repo: '', actions_count: 0,
    });
    expect(JSON.parse(outputs.access)).toEqual([{ repo: INTERN, scope: 'read/write' }]);
    expect(text).toBe('please help');
    expect(agent.prompt).toMatch(/^You are @the-intern-bot working on repository TheDeepestSpace\/the-intern, issue\/PR #7\./);
    // Untrusted text never reaches $GITHUB_OUTPUT.
    expect(githubOutput).not.toContain('please help');
  });

  it('falls back to the default request for a bare mention', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('issue_comment', {
      raw: { repository: { full_name: INTERN }, issue: { number: 1, user: { login: 'b' } }, comment: { user: { login: 'a' }, body: '@the-intern-bot' } },
    }));
    expect(JSON.parse(outputs.access)).toEqual([{ repo: INTERN, scope: 'read/write' }]);
    expect(text).toBe('Please inspect the context and assist with this issue or pull request.');
  });

  it('treats a reply on a bot-authored thread as an implicit request', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('issue_comment', {
      raw: { repository: { full_name: INTERN }, issue: { number: 1, user: { login: 'the-intern-bot[bot]' } }, comment: { user: { login: 'a' }, body: 'go ahead' } },
    }));
    expect(outputs.agent).toBe('default');
    expect(outputs.backend_explicit).toBe('false');
    expect(text).toBe('go ahead');
  });

  it('fails closed when nothing matches, the agent disagrees with the worker, or the owner is not allowlisted', () => {
    const base = { repository: { full_name: INTERN }, issue: { number: 1, user: { login: 'b' } } };
    expect(() => run('repository_dispatch', dispatch('issue_comment', { raw: { ...base, comment: { user: { login: 'a' }, body: 'no mention' } } }))).toThrow(/no agent trigger/);
    expect(() => run('repository_dispatch', dispatch('issue_comment', { agent: 'telegram', raw: { ...base, comment: { user: { login: 'a' }, body: '@the-intern-bot x' } } }))).toThrow(/routes this event to 'default'/);
    expect(() => run('repository_dispatch', dispatch('issue_comment', { raw: { ...base, repository: { full_name: 'evil/x' }, comment: { user: { login: 'a' }, body: '@the-intern-bot x' } } }))).toThrow(/not allowlisted/);
  });

  it('fails closed when agentic.yaml is missing or invalid', () => {
    const bad = path.join(dir, 'bad.yaml');
    fs.writeFileSync(bad, 'version: 2\n');
    const ev = dispatch('issue_comment', { raw: { repository: { full_name: INTERN }, issue: { number: 1, user: { login: 'b' } }, comment: { user: { login: 'a' }, body: '@the-intern-bot x' } } });
    expect(() => run('repository_dispatch', ev, { AGENTIC_FILE: bad })).toThrow(/invalid/);
    expect(() => run('repository_dispatch', ev, { AGENTIC_FILE: path.join(dir, 'missing.yaml') })).toThrow(/missing/);
  });
});

describe('comment trigger (review comment, system events, workflow_dispatch)', () => {
  it('keeps the inline review thread comment id and event type', () => {
    const { outputs } = run('repository_dispatch', dispatch('pull_request_review_comment', {
      raw: { repository: { full_name: INTERN }, pull_request: { number: 3, user: { login: 'z' } }, comment: { id: 555, user: { login: 'a' }, body: '@the-intern-bot agy address this', pull_request_review_id: 1 } },
    }));
    expect(outputs).toMatchObject({ agent: 'default', issue_number: '3', comment_id: '555', event_type: 'pull_request_review_comment', backend: 'agy' });
  });

  const BOT = 'the-intern-bot[bot]';

  it('routes ci_failure to ci_fixer with the declared request (and the default preamble)', () => {
    const { outputs, text, agent } = run('repository_dispatch', dispatch('ci_failure', {
      raw: {
        installation: { id: 1 }, repository: { full_name: INTERN }, pull_request: { number: 9, user: { login: BOT } },
        check_suite: { conclusion: 'failure', html_url: 'https://x/checks', head_sha: 'deadbeef' },
      },
    }));
    expect(outputs).toMatchObject({ agent: 'ci_fixer', target_repo: INTERN, issue_number: '9', installation_id: '1', event_type: 'ci_failure', backend: 'claude' });
    expect(JSON.parse(outputs.access)).toEqual([{ repo: INTERN, scope: 'read/write' }]);
    expect(text).toBe(
      'CI is failing on this PR (conclusion: failure). Check suite: https://x/checks. This check suite ran against commit `deadbeef`. '
      + 'Before investigating, compare that commit to the PR\'s current head (e.g. `gh pr view 9 --json headRefOid`). '
      + 'If the PR\'s head has already moved past `deadbeef`, this failure is stale - a newer commit supersedes it, so stop immediately without commenting or pushing anything. '
      + 'Otherwise, investigate the failing checks and push a fix.',
    );
    expect(agent.prompt).toMatch(/^You are @the-intern-bot working on repository TheDeepestSpace\/the-intern, issue\/PR #9\./);
  });

  it('routes merge_conflict to conflict_fixer', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('merge_conflict', {
      raw: {
        installation: { id: 1 }, repository: { full_name: INTERN }, pull_request: { number: 4, user: { login: BOT } },
        merge_conflict: { mergeable_state: 'dirty', base_ref: 'main' },
      },
    }));
    expect(outputs).toMatchObject({ agent: 'conflict_fixer', issue_number: '4', event_type: 'merge_conflict' });
    expect(text).toBe('A push to main left this PR unmergeable (mergeable_state: dirty). Merge or rebase the latest default branch into this PR\'s branch, resolve the conflicts, and push the fix.');
  });

  it('routes merge_conflict on a specage/* head branch to conflict_fixer_specage', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('merge_conflict', {
      raw: {
        installation: { id: 1 }, repository: { full_name: INTERN },
        pull_request: { number: 4, user: { login: BOT }, head: { ref: 'specage/foo' } },
        merge_conflict: { mergeable_state: 'dirty', base_ref: 'main' },
      },
    }));
    expect(outputs).toMatchObject({ agent: 'conflict_fixer_specage', issue_number: '4', event_type: 'merge_conflict' });
    expect(text).toMatch(/specage PR unmergeable.*\.specage\/config\.yaml.*`Spec:` trailers/);
  });

  it('routes coderabbit_review to review_responder', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('coderabbit_review', {
      raw: {
        installation: { id: 1 }, repository: { full_name: INTERN }, pull_request: { number: 6, user: { login: BOT } },
        coderabbit_review: { html_url: 'https://x/r', reviewer: 'coderabbitai[bot]', action: 'submitted' },
      },
    }));
    expect(outputs).toMatchObject({ agent: 'review_responder', issue_number: '6', event_type: 'coderabbit_review' });
    expect(text).toBe('CodeRabbit posted a review on PR #6 (https://x/r). Read it and address any actionable feedback.');
  });

  it('refuses a system dispatch whose PR was not authored by an allowed author', () => {
    expect(() => run('repository_dispatch', dispatch('ci_failure', {
      raw: {
        installation: { id: 1 }, repository: { full_name: INTERN }, pull_request: { number: 9, user: { login: 'mallory' } },
        check_suite: { conclusion: 'failure', html_url: 'https://x/checks', head_sha: 'deadbeef' },
      },
    }))).toThrow(/no agent trigger/);
  });

  it('refuses a system dispatch the worker routed to a different agent', () => {
    expect(() => run('repository_dispatch', dispatch('merge_conflict', {
      agent: 'ci_fixer',
      raw: {
        installation: { id: 1 }, repository: { full_name: INTERN }, pull_request: { number: 4, user: { login: BOT } },
        merge_conflict: { mergeable_state: 'dirty', base_ref: 'main' },
      },
    }))).toThrow(/named agent 'ci_fixer'/);
  });

  it('routes legacy workflow_dispatch inputs (incl. queued retries) to the default agent', () => {
    const { outputs, text } = run('workflow_dispatch', { inputs: {} }, {
      INPUT_TARGET_REPO: INTERN, INPUT_PR_NUMBER: '55', INPUT_COMMENT_BODY: 'Review specage PR x#55', INPUT_INSTALLATION_ID: '777',
    });
    expect(outputs).toMatchObject({ agent: 'default', target_repo: INTERN, issue_number: '55', installation_id: '777', event_type: 'workflow_dispatch' });
    expect(text).toBe('Review specage PR x#55');
  });
});

describe('manual trigger (workflow_dispatch with agent + parameters)', () => {
  it('resolves the existing-PR fixers against the given PR, never the implement flow', () => {
    for (const a of ['specage_ci_fixer_pr', 'specage_conflict_fixer_pr']) {
      const { outputs, text } = run('workflow_dispatch', { inputs: { agent: a, parameters: JSON.stringify({ repo: SPECAGE, pr_number: 133 }) } });
      expect(outputs).toMatchObject({ agent: a, target_repo: SPECAGE, issue_number: '133', event_type: 'manual' });
      expect(JSON.parse(outputs.access)).toEqual([{ repo: SPECAGE, scope: 'read/write' }, { repo: DATA, scope: 'read/write' }]);
      expect(text).toContain(`${SPECAGE}#133`);
      expect(text).toContain('Do NOT open a new PR');
    }
    const r = run('workflow_dispatch', { inputs: { agent: 'specage_rereview_pr', parameters: JSON.stringify({ repo: SPECAGE, pr_number: 133 }) } });
    expect(r.outputs.prompt_path).toBe('protocol/PROTOCOL.md');
    expect(r.text).toContain(`${SPECAGE}#133`);
  });

  it('resolves the implementer with typed parameters and its own scope', () => {
    const { outputs, text, agent } = run('workflow_dispatch', { inputs: { agent: 'specage_implementer', parameters: JSON.stringify({ repo: SPECAGE, issue_number: 12 }) } });
    expect(outputs).toMatchObject({ agent: 'specage_implementer', target_repo: SPECAGE, issue_number: '12', event_type: 'manual', backend: 'claude' });
    expect(JSON.parse(outputs.access)).toEqual([{ repo: SPECAGE, scope: 'read/write' }, { repo: DATA, scope: 'read' }]);
    expect(agent.prompt).toMatch(/^Implement TheDeepestSpace\/specage#12 following the spec in the specage data repo\.\n/);
    expect(agent.prompt).toContain('do NOT run the implement flow');
    expect(text).toContain('specage_implementer');
    expect(text).toContain('issue_number=12');
  });

  it('rejects mistyped parameters, unknown agents and bad JSON', () => {
    expect(() => run('workflow_dispatch', { inputs: { agent: 'specage_implementer', parameters: '{"repo":"TheDeepestSpace/specage","issue_number":"12"}' } })).toThrow(/integer/);
    expect(() => run('workflow_dispatch', { inputs: { agent: 'ghost', parameters: '{}' } })).toThrow(/no agent trigger/);
    expect(() => run('workflow_dispatch', { inputs: { agent: 'specage_implementer', parameters: '{nope' } })).toThrow(/valid JSON/);
  });
});

describe('commit trigger (agent_commit)', () => {
  const push = (over = {}) => dispatch('agent_commit', {
    agent: 'specage_planner', repo: DATA, branch: 'specages/specage/spec', sha: 'abc123', author: 'specage-app[bot]',
    message: 'spec: add node', paths: ['spec.specage'], installation_id: '42', ...over,
  });

  it('resolves the planner: project from the branch capture, prompt file, actions and a request naming the push', () => {
    const { outputs, text, agent } = run('repository_dispatch', push());
    expect(outputs).toMatchObject({
      agent: 'specage_planner', target_repo: DATA, issue_number: '', installation_id: '42', event_type: 'agent_commit',
      prompt_repo: SPECAGE, prompt_ref: '', prompt_path: 'protocol/PROTOCOL.md', actions_count: 4,
    });
    expect(JSON.parse(outputs.access)).toEqual([{ repo: SPECAGE, scope: 'read/write' }, { repo: DATA, scope: 'read/write' }]);
    expect(text).toBe(`Commit abc123 was pushed to branch specages/specage/spec of ${DATA} by specage-app[bot].\nBranch captures: project=specage.\n\nCommit message:\nspec: add node`);
    expect(agent.match.values.matcher).toEqual({ project: 'specage' });
  });

  it('resolves the reviewer (project read/write, data read) from a review-branch push by the bot', () => {
    const { outputs } = run('repository_dispatch', push({ agent: 'specage_reviewer', branch: 'specages/specage/review', author: 'the-intern-bot[bot]', message: `review ${SPECAGE}#12` }));
    expect(outputs.agent).toBe('specage_reviewer');
    expect(JSON.parse(outputs.access)).toEqual([{ repo: SPECAGE, scope: 'read/write' }, { repo: DATA, scope: 'read' }]);
  });

  it('fails closed on an undeclared project, a wrong author, or a worker/workflow agent mismatch', () => {
    expect(() => run('repository_dispatch', push({ branch: 'specages/unknown/spec' }))).toThrow(/access:/);
    expect(() => run('repository_dispatch', push({ author: 'mallory' }))).toThrow(/no agent trigger/);
    expect(() => run('repository_dispatch', push({ agent: 'specage_reviewer' }))).toThrow(/routes this event to 'specage_planner'/);
  });
});

describe('telegram trigger (telegram_message)', () => {
  it('resolves the telegram agent: unscoped access, 360m timeout, params from anywhere in the text', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('telegram_message', { agent: 'telegram', text: 'backend=codex fix the parser bug model=sol', chat_id: 777, message_id: 101 }));
    expect(outputs).toMatchObject({ agent: 'telegram', target_repo: '', issue_number: '', backend: 'codex', model: 'sol', timeout_minutes: 360, prompt_repo: INTERN, prompt_path: 'instructions/telegram.md' });
    expect(JSON.parse(outputs.access)).toEqual([{ repo: '*', scope: 'read/write' }]);
    expect(text).toBe('fix the parser bug');
  });

  it('handles a queued retry payload without an agent name and empty text', () => {
    const { outputs, text } = run('repository_dispatch', dispatch('telegram_message', { chat_id: 1, message_id: 2 }));
    expect(outputs.agent).toBe('telegram');
    expect(text).toBe('');
  });
});

describe('schedule trigger (security_researcher)', () => {
  const env = { SCHEDULE_AGENT: 'security_researcher', SCHEDULE_DATE: '2026-12-12' };

  it('resolves the daily pick: one repo, read-only, request names it, 90m timeout', () => {
    const { outputs, text, githubOutput } = run('schedule', { schedule: '30 5 * * *' }, env);
    const access = JSON.parse(outputs.access);
    expect(access).toHaveLength(1);
    expect(access[0].scope).toBe('read');
    expect(access[0].repo).toMatch(/^TheDeepestSpace\//);
    expect(outputs).toMatchObject({
      agent: 'security_researcher', target_repo: access[0].repo, issue_number: '', event_type: 'schedule',
      backend: 'claude', timeout_minutes: 90, prompt_repo: INTERN, prompt_path: 'instructions/security-researcher.md',
    });
    expect(text).toContain(`Repository to audit today: ${access[0].repo}.`);
    expect(githubOutput).toContain('agent=security_researcher');
    // Same date, same pick (stateless re-runs).
    expect(run('schedule', { schedule: '30 5 * * *' }, env).outputs.target_repo).toBe(outputs.target_repo);
  });

  it('skips listed repos in the pick and exits cleanly when none remain', () => {
    const all = JSON.parse(run('schedule', { schedule: '30 5 * * *' }, env).outputs.access)[0].repo;
    const picked = run('schedule', { schedule: '30 5 * * *' }, { ...env, SCHEDULE_SKIP: all }).outputs.target_repo;
    expect(picked).not.toBe(all);
    const every = ['the-intern', 'specage', 'tbgwaf'].map((r) => `TheDeepestSpace/${r}`);
    const { outputs } = run('schedule', { schedule: '30 5 * * *' }, { ...env, SCHEDULE_SKIP: every.join(',') });
    expect(outputs).toEqual({ no_project: 'true' });
  });

  it('honors a project override on workflow_dispatch, refusing unlisted ones', () => {
    const { outputs } = run('workflow_dispatch', { inputs: { project: 'specage' } }, { SCHEDULE_AGENT: 'security_researcher' });
    expect(outputs.target_repo).toBe('TheDeepestSpace/specage');
    expect(JSON.parse(outputs.access)).toEqual([{ repo: 'TheDeepestSpace/specage', scope: 'read' }]);
    expect(() => run('schedule', { schedule: '30 5 * * *' }, { ...env, SCHEDULE_PROJECT: 'TheDeepestSpace/the-intern-data' }))
      .toThrow(/not in trigger.schedule.projects/);
  });

  it('fails closed on a schedule event that names no agent', () => {
    expect(() => run('schedule', { schedule: '30 5 * * *' })).toThrow(/SCHEDULE_AGENT/);
  });
});

describe('resolve()', () => {
  it('rejects unsupported events', () => {
    expect(() => resolve({ GITHUB_EVENT_NAME: 'push' })).toThrow(/unsupported event/);
  });
});

describe('secrets= comment param (issue #345)', () => {
  const OWNER = { login: 'TheDeepestSpace', id: 11333378, type: 'User' };
  const BOT_USER = { login: 'the-intern-bot[bot]', id: 308992161, type: 'Bot' };
  const commentEvent = (body, { user = OWNER, sender = user, action = 'created' } = {}) => dispatch('issue_comment', {
    agent: 'default',
    raw: {
      action,
      installation: { id: 4242 },
      repository: { full_name: INTERN },
      issue: { number: 7, user: { login: 'bob' } },
      comment: { user, body },
      sender,
    },
  });

  it('grants an owner-authored created comment: names in outputs and agent.json, stripped from text', () => {
    const { outputs, text, agent, githubOutput } = run('repository_dispatch',
      commentEvent('@the-intern-bot secrets=FLY_API_TOKEN,OTHER deploy it'));
    expect(outputs.secrets).toBe('FLY_API_TOKEN,OTHER');
    expect(outputs.secrets_denied).toBe('');
    expect(text).toBe('deploy it');
    expect(agent.injected_secrets).toEqual(['FLY_API_TOKEN', 'OTHER']);
    expect(githubOutput).toContain('secrets=FLY_API_TOKEN,OTHER');
  });

  it('a comment without secrets= emits empty outputs and no denial', () => {
    const { outputs } = run('repository_dispatch', commentEvent('@the-intern-bot deploy it'));
    expect(outputs.secrets).toBe('');
    expect(outputs.secrets_denied).toBe('');
  });

  it('denies a bot-authored comment asking for secrets (self-trigger can never escalate)', () => {
    const { outputs, agent } = run('repository_dispatch',
      commentEvent('@the-intern-bot secrets=FLY_API_TOKEN go', { user: BOT_USER }));
    expect(outputs.secrets).toBe('');
    expect(outputs.secrets_denied).toMatch(/not a human user account/);
    expect(agent.injected_secrets).toEqual([]);
  });

  it('denies an edited comment even when the author is the owner', () => {
    const { outputs } = run('repository_dispatch',
      commentEvent('@the-intern-bot secrets=FLY_API_TOKEN go', { action: 'edited' }));
    expect(outputs.secrets).toBe('');
    expect(outputs.secrets_denied).toMatch(/never edits/);
  });

  it('denies an owner login with a different numeric id (renamed/reused login)', () => {
    const { outputs } = run('repository_dispatch',
      commentEvent('@the-intern-bot secrets=FLY_API_TOKEN go', { user: { ...OWNER, id: 999 } }));
    expect(outputs.secrets).toBe('');
    expect(outputs.secrets_denied).toMatch(/not the configured owner/);
  });

  it('denies the workflow_dispatch fallback path (no author identity to verify)', () => {
    const { outputs } = run('workflow_dispatch', {}, {
      INPUT_TARGET_REPO: INTERN,
      INPUT_PR_NUMBER: '7',
      INPUT_COMMENT_BODY: 'secrets=FLY_API_TOKEN deploy it',
    });
    expect(outputs.secrets).toBe('');
    expect(outputs.secrets_denied).not.toBe('');
  });
});

describe('reviewer agents', () => {
  it('a manual reviewer dispatch resolves read-only access, explicit permissions and the review flag', () => {
    const { outputs, agent } = run('workflow_dispatch', {}, {
      INPUT_AGENT: 'reviewer', INPUT_PARAMETERS: JSON.stringify({ repo: INTERN, pr_number: 12, author_backend: 'claude' }),
    });
    expect(outputs.is_review).toBe('true');
    expect(JSON.parse(outputs.access)).toEqual([{ repo: INTERN, scope: 'read' }]);
    expect(JSON.parse(outputs.permissions)).toEqual({ metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'write' });
    expect(outputs.issue_number).toBe('12');
    expect(agent.params.author_backend).toBe('claude');
  });
  it('ordinary agents carry no explicit permissions and are not reviews', () => {
    const { outputs } = run('workflow_dispatch', {}, { INPUT_TARGET_REPO: INTERN, INPUT_PR_NUMBER: '3', INPUT_COMMENT_BODY: '@the-intern-bot hi' });
    expect(outputs.is_review).toBe('false');
    expect(outputs.permissions).toBe('');
  });
});
