# Cross-repo scheduled jobs (design, issue #380)

Other repos declare scheduled agent jobs (a prompt + a cron); the-intern runs
them. the-intern never learns what a job does: the prompt stays in the
declaring repo.

**Status.** Implemented: schema + planner (`scripts/lib/repo-schedules.js`,
pure), collector (`scripts/repo-schedules.js`), state branch I/O
(`scripts/manage-repo-schedules-state.js`), hourly workflow
(`.github/workflows/repo-schedules.yml`), ticked by the worker's Cron Trigger
with the GitHub cron as backup, the `repo_schedules` allowlist and the
`github-actions[bot]` dispatch caller in `agentic.yaml`. Owner decisions on the
original open questions are folded in below.

## Schema: `.the-intern/schedules.yaml` (default branch only)

```yaml
version: 1
jobs:
  - name: daily-generator        # [a-z0-9_-], unique in the file
    cron: '0 3 * * *'            # 5-field UTC; must fire at most hourly
    prompt_file: .the-intern/prompts/daily-generator.md   # path in this repo
    # optional:
    backend: claude              # claude|codex|agy, default: the-intern default
    model: default
    timeout: 90m                 # default 60m, max 360m
    access: read                 # read (default) | read/write, see Security model
```

Unknown keys are errors, so `secrets` and other repos can't be declared. At
most 10 jobs per file. A separate schema from `agentic.yaml` on purpose:
`agentic.yaml` is the owner-reviewed security boundary, and this file is
writable by anyone with push rights to the declaring repo.

## Collector: its own hourly tick

A new workflow (`repo-schedules.yml`, cron `7 * * * *`) rather than a step in
the nightly crawl. Reasons: the crawl runs once a day (04:30), so jobs could
only fire daily and a missed/failed crawl would also drop every job; the crawl
has a 30m job budget and its own concurrency group; failures here shouldn't
block Dependabot sweeps. Hourly matches the "at most hourly" cron rule.

**Tick source.** GitHub's cron is unreliable in practice (runs observed
5–8.5h apart, so jobs crossed the 6h lateness cutoff and were recorded
`missed`). The Cloudflare worker therefore fires the tick: a Cron Trigger
(`worker/wrangler.toml`, `2 * * * *`) runs its `scheduled()` handler, which
mints an App installation token for this repo and calls `workflow_dispatch` on
`repo-schedules.yml` at `main`. The GitHub cron stays as a backup. Duplicate
ticks are safe: the concurrency group serializes them and a slot whose
`lastFire` is recorded is never picked up again. A failed dispatch (token mint,
install lookup or the API call) is logged with `console.error` and rethrown,
so the Cron Event shows as failed in the Cloudflare dashboard (Workers ->
the-intern-bot-relay -> Logs / Cron Events). The App needs **Actions: write**
on this repo for the dispatch.

Per tick:
1. Take the allowlist `agentic.yaml` `repo_schedules.repos` (aliases or
   owner/repo, no wildcards, default-deny; empty = nothing runs). Installing
   the app and adding a file is not enough. Archived repos are skipped.
2. For each, with a read-only token scoped to that repo (contents only), read
   `.the-intern/schedules.yaml` **at the default branch head**. Absent = skip
   silently. A repo that can't be read this tick keeps its state and is retried.
3. `planTick()`: validate; compute due jobs; apply the per-tick cap (default 5; the rest
   stay due and go next tick).
4. Persist state, then dispatch each due job. Report problems via Telegram.

## State (data repo)

Orphan branch `repo-schedules` of the-intern-data, one `repo-schedules.json`
(same git-branch-as-datastore pattern as `pending-retries`; pushes retry on
non-fast-forward):
`{"o/r#job": {"lastFire": <cron fire ms>, "firedAt", "outcome"}, "_invalid": {"o/r": "<error set>"}}`
- `lastFire`: the schedule slot last handled. Due = latest cron fire time `> lastFire`,
  so a slot is never picked up twice. Several missed fires coalesce into one run.
- `firedAt` / `outcome`: when, and `dispatched | missed | dispatch-failed`.
- A fire more than 6h late is recorded `missed` and reported, not run
  (no surprise catch-up after an outage).
- State is written **before** dispatch (at-most-once: a crash between the two
  loses one run, never doubles it; a failed dispatch is recorded and reported,
  not retried), and the workflow has a concurrency group so ticks never overlap.
- Job keys for repos/jobs no longer present (or off the allowlist) are pruned.
- `_invalid` makes the invalid-file report fire once per distinct error set.

### PR-agnostic

Scheduling, state and the dispatch context never look at pull requests: many
jobs (reports, reviews) open none. The collector fires every due slot. A job
that wants to avoid duplicate work (e.g. skip while its previous PR is open)
says so in its own prompt.

## Security model

- The repo is the boundary. The token is scoped **only to the declaring repo**:
  no other repos, no secrets (the dispatch entry grants no extra access,
  callbacks or inline prompts). Per-job `access` picks the scope:
  - `read` (**default**): read-only token. The job can analyse and report but
    cannot push or open PRs.
  - `read/write`: contents/PRs write on that one repo, like an issue agent.
  Opting into write is a line in a file reviewed with the repo's own PRs.
- The prompt is fetched from the default branch (`@$default`, pinned to a sha
  recorded in the run summary) via `fetch-prompt-file.js`, only from the target
  repo's `.the-intern/prompts/*`.
- Default branch only: a PR can't plant or alter a job until it is merged.
- **Allowlist only**: `repo_schedules.repos` in `agentic.yaml` (owner-reviewed).
- **Dispatch hop.** The collector fires `dispatcher.yml` with the workflow's
  `GITHUB_TOKEN`, so the actor is `github-actions[bot]`: that login is the
  `scheduler` caller in `dispatch.callers`. Limits: repos `TheDeepestSpace/*`;
  no extra access/callbacks/inline prompts; prompts only `{repo: $target,
  paths: ['.the-intern/prompts/*'], refs: ['$default']}`. New validator support:
  `$target` as a prompt repo (must equal the dispatch's `repo`), the `$default`
  ref (matches only a literal `$default` entry, never a glob), caller
  `target_scope` (ceiling for the target repo's scope) and request fields
  `repo_scope` and `timeout` (can only lower the agent timeout). The allowlist
  itself is enforced by the collector; the caller entry is the backstop, not a
  second allowlist. Anything in this repo with `actions: write` can use the
  same actor, which is why the entry is so narrow.
- Caps: 5 jobs/tick, 10 jobs/file, hourly minimum cadence, timeout <= 360m.
  Dispatched runs of one repo serialize (dispatcher concurrency group is per
  target repo/issue).
- Prompt text is untrusted-but-allowlisted, same as `dispatch_agent` prompts.

## Failure reporting

Telegram only (admin chat), no data-repo report log: invalid schedules file
(once per distinct error set, not hourly), missed fire, deferred by cap,
dispatch failure. A collector crash goes through `notify-failure`. A job's own
failure goes through the existing `notify-failure` / outcome handling.

## Reuse of `agentic.yaml` + `generate-schedule-workflows.js`?

Not usable for this. That path renders one workflow file per job with the cron
as a literal, so every new repo job would need a PR into the-intern, which is
exactly what we want to avoid. A single dynamic collector is required. The
session itself, though, should reuse `dispatcher.yml`'s `dispatch_agent` path
(prompt fetch, token scoping, run log, callback) instead of a new runner.

## Example (tbgwaf, doc only)

`.the-intern/schedules.yaml`:
```yaml
version: 1
jobs:
  - name: urban-generator
    cron: '0 3 * * *'
    prompt_file: .the-intern/prompts/urban-generator.md
    timeout: 120m
    access: read/write
```
`.the-intern/prompts/urban-generator.md` (in tbgwaf) tells the agent to read
`.the-intern/done.md` (types already built), skip the night if its previous
PR is still open (the prompt's own check), otherwise pick a new type (skyscraper,
school, parking lot, park...), research it, build a parameterised generator,
wire it into the urban map generator, append the type to `done.md` in the same
PR, and open the PR.
The done-list lives in the repo (not the-intern state) so it is reviewed with
the PR and stays the repo's concern.

## Decisions (formerly open questions)

1. Dispatch hop: option (a), a caller entry in `dispatch.callers`.
2. Allowlist only (`repo_schedules.repos`).
3. Write scope per job (`access: read | read/write`, default `read`), token
   limited to the declaring repo either way.
4. State on the `repo-schedules` orphan branch: per job `lastFire`, `firedAt`,
   `outcome`. No PR association anywhere; duplicate-work avoidance is the
   job prompt's business.
5. Defaults kept: 5 jobs/tick, 10 jobs/file, at most hourly, 6h lateness
   cutoff, timeout <= 360m. Reporting is Telegram only.

Onboarding a repo: add it to `repo_schedules.repos` (currently empty) in a PR.
