# Policy providers

A **policy provider** is an external system, such as another GitHub App, that
owns some of the work the-intern does. It decides which repos and PRs are under
its **jurisdiction**. On in-jurisdiction work, the-intern adds the provider's
policies to *any* agent run (comment, CI fixer, conflict fixer, review
responder, dispatch) and reports back through callbacks.

the-intern only knows the concept. Provider names never appear in `scripts/`
or `worker/`: everything comes from `agentic.yaml` and the provider's own
files. Project repos stay unaware of both the-intern and the provider. No
config files live in project repos.

## Declaring a provider (`agentic.yaml`)

```yaml
policy_providers:
  acme:
    identity: acme-app[bot]           # the provider's GitHub login (trusted actor)
    targets: ['Acme/*']               # repos it may claim: alias | owner/repo | owner/* (default-deny)
    required: true                    # see "Failure handling" (default false)
    jurisdiction:
      file: { repo: acme_data, path: jurisdiction.yaml, ref: main }   # pinned; sha recorded
    policies:
      prompts:                        # appended to the agent prompt, in order
        - { repo: acme, path: prompts/policy.md, ref: main }
      access:                         # ceiling for the grants an index entry may ask for
        - { repo: acme_data, scope: read/write }
    callbacks:
      - { repo: acme, workflow: callback.yml, events: [run_completed, pr_pushed] }
    takes_over: [ci_failure]          # optional: skip the-intern's own agent for these events
```

`scripts/lib/agentic.js` validates the block in CI and in the worker. It
rejects unknown keys anywhere and requires pinned refs (a branch, tag or sha,
never `$default`). Repo owners must be allowlisted. The `identity` must not be
the bot and must be unique across providers. The block takes these values:

- `callbacks[].events` takes `run_completed` (the default), `pr_pushed`,
  `ci_failed` and `merge_conflict`.
- `takes_over` takes `comment`, `ci_failure`, `merge_conflict` and `review`.
  It never takes `dispatch`, since a dispatch is the provider asking.
- `jurisdiction` takes exactly one check kind. Today that is only `file`. A
  callable check (a workflow or endpoint) would be a new key with the same
  result shape. Nothing else changes.

## Jurisdiction index (provider-owned file)

The provider keeps this file in its own repo, at the pinned `jurisdiction.file`.
Onboarding a project is a change on the provider's side only. The file is
YAML, and JSON also works:

```yaml
version: 1
entries:
  - repo: Acme/app               # concrete owner/repo
    branches: ['acme/*']         # optional head-branch globs; omitted = whole repo (issues too)
    context:                     # optional opaque map: shown to the agent, echoed in callbacks
      project: app
      data_repo: Acme/acme-data
    access:                      # optional; each grant must fit policies.access, else refused
      - { repo: Acme/acme-data, scope: read/write }
```

Matching rules:

- The first entry that covers the target wins.
- An entry with `branches` only covers PRs (or PR-less branch events) whose
  head branch matches.
- An entry for a repo outside the provider's `targets` never matches.
- Unknown keys, a wrong `version`, a malformed `access` entry, or a `context`
  over 8000 characters make the whole index invalid. An invalid index counts
  as a failed check.

## Engine hook

`scripts/resolve-policies.js` runs in `dispatcher.yml`'s `detect-image` job,
after `resolve-agent.js` and before any token is minted. It only runs for
runs that have a repo target and a `comment`, `ci_failure`, `merge_conflict`,
`review` or `dispatch` trigger. For each run it does the following:

1. It looks up whether `issue_number` is a PR and, if so, its head branch and
   SHA. A PR-less `ci_failure` uses the event's `head_branch`.
2. It fetches the jurisdiction index, then each policy prompt, of every
   provider whose `targets` cover the target or a repo in the agent's access.
   Each fetch resolves the pinned ref to a sha and uses its own read-only
   token. This happens once per run, and the result is cached in
   `policy.json`.
3. It matches the target against the indexes:
   - **No match:** `agent.json` is unchanged, so behaviour is unchanged.
   - **One match:** the context, prompt provenance, callbacks and bounded
     access grants are written to `agent.json` (`agent.policy`). The merged
     list becomes the `access` output that every later token is minted from.
   - **Two or more providers claim it:** the run fails. Policies are never
     merged.
4. If the event kind is in the provider's `takes_over`, it sets the
   `taken_over=true` output. The `ensure-agent-overlay` and `handle` jobs are
   then skipped, and only the callbacks fire.

`scripts/assemble-prompt.js` appends the provider block after
`shared-style.md`, so the provider's rules override the generic style rules.
The block holds the target, the provider, the opaque context, and the full
text of each policy prompt. The provenance (`repo:path@ref (sha)`, granted
and refused access) is logged to the private run log only. The public
Actions log shows only the provider name.

## Failure handling

A check fails when the index can't be reached, the index is malformed, a
policy prompt can't be fetched, or the PR lookup fails. What happens next
depends on the provider's `required` setting:

| provider | what happens |
| --- | --- |
| `required: true` | The `detect-image` job fails, nothing runs, and `notify-failure` pings Telegram (fail closed). |
| `required: false` (default) | The run goes on without that provider's policies, and a Telegram report names the provider and the error. |

Providers that only cover other repos in the agent's access never fail the
run. If one of them fails its check, the helper below answers "unknown" for
that provider.

## Agent-side check

Agents may create branches or PRs that the run didn't target. Before pushing
to one, the prompt tells the agent to run this check:

```
node <scripts>/policy-check.js <owner/repo> [<pr number>|<branch>]
```

It answers from the per-run cache (`/tmp/policy-cache.json`), so it needs no
access to the provider repos. A PR number is resolved to its head branch with
`gh`. It prints JSON and uses these exit codes:

| exit | meaning | output |
| --- | --- | --- |
| `0` | in jurisdiction | the provider, the context and, if its policies aren't in the prompt already, the policy text |
| `1` | not in any jurisdiction | |
| `2` | unknown (a check failed, or bad usage) | |

Extra access can't change mid-run.

## Callbacks

The `callback` job (`if: always()`) fires a `workflow_dispatch` on each of the
provider's callbacks, once per event. The inputs are the same as the
[dispatch_agent callback](../../README.md#dispatch_agent-generic-caller-dispatch),
plus `event`:

| input | |
| --- | --- |
| `status` | `success`, `failure` or `cancelled`. `skipped` when the provider took the event over. |
| `run_url`, `pr`, `issue`, `branch`, `head_sha` | The PR state after the run, looked up best effort. |
| `context` | The provider's jurisdiction `context` (JSON). |
| `event` | `run_completed`, `pr_pushed`, `ci_failed` or `merge_conflict`. |

Each event fires under these conditions:

- `run_completed` fires after every run that wasn't taken over. It is skipped
  when the run's own dispatch callback already targets the same workflow, so
  a dispatch from the provider is not reported twice.
- `pr_pushed` fires when the PR's head after the run differs from its head at
  the start. For an issue target it fires for the PR found for the issue. The
  receiver dedupes per head SHA.
- `ci_failed` and `merge_conflict` fire for runs triggered by those events.
  They also fire when the event was taken over.

The payload is a hint: receivers must re-read GitHub state. The callback
workflow must declare all eight inputs. The-intern's App needs *Actions:
write* on the callback repo.

## Security

Provider prompts and index contents are untrusted but allowlisted. The
following limits apply:

- Everything comes from pinned refs, and each resolved sha is recorded in the
  run log.
- Jurisdiction can only *add* policies and access.
- Grants never exceed `policies.access`, and refused grants are logged.
- A provider never reaches repos outside its `targets`.
- The agent's own `access` is never narrowed or replaced.

## Migration: specage

The order is chosen so that current specage runs keep working throughout:

1. **Done (this change).** The generic mechanism, docs and tests are in.
   `policy_providers` is empty, so nothing changes yet.
2. **specage side** (TheDeepestSpace/specage#238). specage adds a
   `jurisdiction.yaml` in the format above, `prompts/policy.md`, a
   `specage/verify` check run, and a `callback.yml` that accepts `event`.
   Planner, reviewer and worker runs go through `dispatch_agent` / outbox.
3. **the-intern follow-up.** Register `specage` under `policy_providers`. Its
   identity is `specage-app[bot]`, the same login as `dispatch.callers`, and
   its callback is `specage:callback.yml`. Then delete the `specage_*` agents,
   `ci_fixer_specage`, `conflict_fixer_specage` and `specageBlock()`. The
   generic `ci_fixer`, `conflict_fixer` and default comment agent then cover
   `specage/*` PRs. Finally, keep the `specage_outbox` relay as is, or move it
   next to the provider entry, and rename `specage.yml` if no specage meaning
   is left in it.
