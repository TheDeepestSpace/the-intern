# Cross-repo scheduled jobs (design, issue #380)

Other repos declare scheduled agent jobs (a prompt + a cron); the-intern runs
them. the-intern never learns what a job does: the prompt stays in the
declaring repo.

**Status.** Implemented and tested: schema validation, cron/due logic, state
transitions, caps, skip-if-PR-open (`scripts/lib/repo-schedules.js`, pure, no
I/O). **Not wired yet** (see Open questions): the hourly workflow, GitHub/data
repo I/O and the dispatch hop.

## Schema: `.intern/schedules.yaml` (default branch only)

```yaml
version: 1
jobs:
  - name: daily-generator        # [a-z0-9_-], unique in the file
    cron: '0 3 * * *'            # 5-field UTC; must fire at most hourly
    prompt_file: .intern/prompts/daily-generator.md   # path in this repo
    # optional:
    backend: claude              # claude|codex|agy, default: the-intern default
    model: default
    timeout: 90m                 # default 60m, max 360m
    skip_if_pr_open: true        # default true
```

Unknown keys are errors, so `secrets`, `repos`, `access` can't be declared. At
most 10 jobs per file. A separate schema from `agentic.yaml` on purpose:
`agentic.yaml` is the owner-reviewed security boundary, and this file is
writable by anyone with push rights to the declaring repo.

## Collector: its own hourly tick

A new workflow (`repo-schedules.yml`, cron `7 * * * *`) rather than a step in
the nightly crawl. Reasons: the crawl runs once a day (04:30), so jobs could
only fire daily and a missed/failed crawl would also drop every job; the crawl
has a 30m job budget and its own concurrency group; failures here shouldn't
block Dependabot sweeps. Hourly matches the "at most hourly" cron rule.

Per tick:
1. List the app installation's repos (excluding archived/forks/empty).
2. For each, read `.intern/schedules.yaml` **at the default branch head**
   via the contents API (`ref=<default_branch>`). Absent = skip silently.
3. `planTick()`: validate; compute due jobs; apply skip-if-PR-open (open PRs
   whose head branch starts `intern/<job-name>/` or carry label
   `intern-job:<name>`); apply the per-tick cap (default 5; the rest stay due
   and go next tick).
4. Persist state, then dispatch each due job. Report invalid files / missed /
   deferred jobs to the owner via Telegram.

## State (data repo)

`repo-schedules` branch of the-intern-data, one `repo-schedules.json`, same
git-branch-as-datastore pattern as `pending-retries`:
`{"o/r#job": {"lastFire": <cron fire ms>, "firedAt", "outcome"}}`.
- Due = latest cron fire time `> lastFire`. Several missed fires coalesce into one run.
- A fire more than 6h late is recorded `missed` and reported, not run
  (no surprise catch-up after an outage).
- State is written **before** dispatch (at-most-once: a crash between the two
  loses one run, never doubles it), and the workflow has a concurrency group so
  ticks never overlap.
- Job keys for repos/jobs no longer present are pruned.

## Security model

- The repo is the boundary. A job's session gets a token minted for the
  declaring repo only, read/write (like an issue agent on that repo). It may
  not declare secrets, other repos or extra access; the-intern supplies
  those. The prompt is fetched from the default branch via the existing
  `fetch-prompt-file.js`, pinned to a sha recorded in the run summary.
- Default branch only: a PR can't plant or alter a job until it is merged.
- Anything with push access to the default branch can run an agent with that
  repo's write token, so installation is the opt-in: the owner decides which
  repos get the app. Consider an `agentic.yaml` allowlist `repo_schedules.repos`
  (default-deny, matches how `repos:` onboarding works today).
- Caps: jobs/tick, 10 jobs/file, hourly minimum cadence, timeout <= 360m,
  per-job concurrency key `repo-schedule-<repo>#<job>`.
- Prompt text is untrusted-but-allowlisted, same as `dispatch_agent` prompts.

## Failure reporting

Telegram (admin chat) on: invalid schedules file (once per distinct error
set, not hourly), missed fire, deferred by cap, dispatch failure. A job's own
failure goes through the existing `notify-failure` / outcome handling.

## Reuse of `agentic.yaml` + `generate-schedule-workflows.js`?

Not usable for this. That path renders one workflow file per job with the cron
as a literal, so every new repo job would need a PR into the-intern, which is
exactly what we want to avoid. A single dynamic collector is required. The
session itself, though, should reuse `dispatcher.yml`'s `dispatch_agent` path
(prompt fetch, token scoping, run log, callback) instead of a new runner.

## Example (tbgwaf, doc only)

`.intern/schedules.yaml`:
```yaml
version: 1
jobs:
  - name: urban-generator
    cron: '0 3 * * *'
    prompt_file: .intern/prompts/urban-generator.md
    timeout: 120m
```
`.intern/prompts/urban-generator.md` (in tbgwaf) tells the agent to read
`.intern/done.md` (types already built), skip the night if a PR labelled
`intern-job:urban-generator` is open, otherwise pick a new type (skyscraper,
school, parking lot, park...), research it, build a parameterised generator,
wire it into the urban map generator, append the type to `done.md` in the same
PR, and open the PR with that label and branch prefix `intern/urban-generator/`.
The done-list lives in the repo (not the-intern state) so it is reviewed with
the PR and stays the repo's concern.

## Open questions for the owner

1. **Dispatch hop.** `dispatcher.yml` refuses `the-intern-bot[bot]` as caller
   (loop avoidance) and `dispatch.callers` is keyed by actor. Options: (a) add
   a `scheduler` caller entry for the identity the collector fires with and
   allow `repos: ['TheDeepestSpace/*']`, prompts `{repo: $target, paths:
   ['.intern/prompts/*'], refs: [default]}`; (b) a dedicated internal path like
   `execute-actions.js` uses. Preference: (a), small change, but `$target` as a
   prompt repo needs a validator extension. Which?
2. **Allowlist or opt-in by file?** Should every installed repo with a file run
   (current sketch), or only repos listed in `agentic.yaml`?
3. **Write scope.** Is read/write on the declaring repo right, or should jobs
   open PRs from a fork-like branch only (token can't push to default)?
4. **Skip-if-PR-open detection** convention (branch prefix vs label) — the
   planner takes a precomputed set, so either works.
5. **Cap/cadence defaults** (5 jobs/tick, hourly, 6h lateness window).
