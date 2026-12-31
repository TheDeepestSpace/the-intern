# the-intern
Agentic infra

## `agentic.yaml` — who triggers what, with which access

`agentic.yaml` (repo root) is the single source of truth for every agent:
its trigger, the repositories its token may touch, the prompt it runs,
backend/model/effort, timeout, rate limit and the side-effect actions it may
request. It is the security boundary: `.github/CODEOWNERS` requires an owner
review for every change, CI validates it (`node scripts/validate-agentic.js`),
and everything that dispatches an agent reads it — nothing is hardcoded
elsewhere. Invalid or missing file = nothing runs (fail closed).

```
node scripts/validate-agentic.js                      # validate
node scripts/validate-agentic.js --explain event.json # dry-run: which agent, access, prompt, params
```

### Triggers

| Kind | Fires on | Runner |
| --- | --- | --- |
| `comment` | `@the-intern-bot …` on an issue, PR or inline review thread (`verb: '*'` = any mention). A reply on a thread the bot opened and a manual `workflow_dispatch` count as implicit mentions. | `dispatcher.yml` |
| `comment` + `head_branch` | Same as `comment`, restricted to PRs whose head branch matches the glob (e.g. `head_branch: specage/*`); wins over the catch-all, other branches fall back to it. Fires only on an explicit `@mention` or a `changes_requested` review (thread replies and bot status comments never do, regardless of author), and at most `max_attempts` (default 5) times per PR (KV counter). The worker fetches the head ref for `issue_comment` events (not in the payload) and forwards it as `head_ref`. Needs the bot in `ALLOWED_USERS` if its own reviews should fire it. | `dispatcher.yml` |
| `commit` | A push to `repo` on a `branch` pattern (`@name` captures one segment) by a trusted `author` (also the loop guard). | `specage.yml` (`agent_commit` dispatch) |
| `dispatch` | `workflow_dispatch` of `dispatcher.yml` with a `dispatch` JSON input from an allowlisted caller (see [dispatch_agent](#dispatch_agent-generic-caller-dispatch)). | `dispatcher.yml` |
| `manual` | `workflow_dispatch` of `dispatcher.yml` with `agent` + `parameters` (JSON, typed) — what a `dispatch_agent` action fires. | `dispatcher.yml` |
| `telegram` | A message in the admin chat. | `telegram-session.yml` |
| `ci_failure` | A check suite failed on a PR whose author is in `pr_authors` (the worker; no per-commit dedup — loops are bounded by a per-PR attempts cap and `max_runs_per_hour`; `skip_preexisting` = not when every failing check already fails on the base). With `branches: [default]` it instead routes PR-less failures on the default branch, gated by the commit's author/committer in `pr_authors`; `skip_preexisting` compares with the previous commit, and `max_consecutive` (default 3) caps auto-fix dispatches until a green run. | `dispatcher.yml` (`ci_failure` dispatch) |
| `merge_conflict` | A default-branch push (worker, or its mergeability watcher) or the nightly crawl's sweep left a PR by a `pr_authors` author `dirty`. | `dispatcher.yml` (`merge_conflict` dispatch) |
| `review` | A review by one of `reviewers` (CodeRabbit) was `submitted` (`actions`) on a PR by a `pr_authors` author. | `dispatcher.yml` (`coderabbit_review` dispatch) |
| `schedule` | A cron; the agent runs either a `job:` script or, with `prompt`/`prompt_file`, a full LLM session (see below). | its own workflow |

The three system triggers have no human text: the agent's `request` template is
the "New request:" (only `$trigger.<kind>.*` structural fields and `$repo` /
`$issue_number` — never review bodies or titles; a field that resolves empty
fails the run). `pr_authors` is mandatory (omitting it must not mean "any PR"),
the PR's repo is the only repo in `access`, and `limits.max_runs_per_hour`
applies per agent in the worker like for comments. Nothing about which PRs
qualify lives in the worker any more.

### Scheduled jobs

A `schedule` agent declares `trigger.schedule.cron`, `job` (one of the names in
`JOBS`, `scripts/lib/agentic.js`), `timeout`, `concurrency` (group, never
cancel-in-progress), `secrets`, `permissions` and `settings` (scalar tunables
the job's script reads through `scripts/lib/job-settings.js`; an env var of the
old name, e.g. `MAX_REVIEWS`, still overrides). Every schedule agent's workflow file
(`.github/workflows/<agent-name>.yml`) is **generated** from its entry — never
edited by hand (see below).

### Scheduled LLM agents

A `schedule` agent without `job:` is a full LLM session (the usual
`prompt`/`prompt_file`, `prompt_append`, `backend`/`model`/`effort`, `timeout`
and an optional `request` apply; `save_report: <branch>` also saves each run's
report to that orphan branch of the-intern-data, one file per run, see
`scripts/save-agent-report.js`). Because nobody watches a cron run, its reach
is locked down harder than event-triggered agents: `access` may never use
`'*'`, only declared `repos:` aliases or `$trigger.schedule.project`, and that
pick is `scope: read` (the validator rejects anything wider) unless the
agent's `projects` lists exactly one repo, which may opt into `read/write`
(`optimizer`); the generator then mints a contents + pull-requests write token.

`trigger.schedule.projects` lists the `repos:` aliases the run picks its target
from — statelessly: a hash of the date indexes the list, so re-runs on the same
day pick the same project and no KV state is involved. The pick is exposed as
`$trigger.schedule.project` (alias) and `$repo` (owner/repo) for `access`,
`prompt` and `request`. The runner workflow names its agent via the
`SCHEDULE_AGENT` env of `scripts/resolve-agent.js`; a manual
`workflow_dispatch` is a dry-run of the same trigger, and its `project` input
(alias or owner/repo, still only from the list) overrides the daily pick.

`security_researcher` (`security-researcher.yml`, daily at 05:30 UTC) is the
first of these: it audits the picked project in depth
(`instructions/security-researcher.md`) and sends its single best finding — or
an honest "nothing found" — to the admin Telegram chat
(`scripts/send-telegram.js`). Its token is minted with explicit read-only
permissions, so the session cannot push, comment or open issues/PRs anywhere;
Telegram is its only output channel, and the workflow fails (and pings) if no
message was sent. It is limited to the-intern, specage and tbgwaf.

`dead_code_hunter` (`dead-code-hunter.yml`, daily at 05:00 UTC) is the same
shape: one stateless date-hash pick from the-intern/specage/tbgwaf, read-only
token, and a Telegram-only report of verified unused code
(`instructions/dead-code-hunter.md`). Onboarding another project = adding its alias to `repos:`
and to the agent's `projects` list (the app must be installed on it).

`optimizer` (`optimizer.yml`, every 2 days at 03:15 UTC) is the exception to
read-only: a performance engineer for tbgwaf only that lands ONE measured
`perf:` PR per run (or none), skips while its previous PR is open, and logs
past work in tbgwaf's `.the-intern/optimized.md` (`instructions/optimizer.md`).

### Generated schedule workflows

GitHub Actions needs the cron, `timeout-minutes`, concurrency group,
`permissions` and `workflow_dispatch` inputs as literals, so
`agentic.yaml` is the single source of truth and **every** schedule agent's
workflow (LLM or `job:`) is rendered from it, with a "GENERATED FILE — DO NOT
EDIT" header:

- `npm run generate` validates `agentic.yaml` and (re)writes the files
  (`npm run agentic` also re-bundles it for the worker).
- `npm run generate:check` (run by CI) fails on a stale or hand-edited file, a
  generated file with no agent, and any schedule workflow that isn't generated
  (only `ci.yaml`'s own build schedule is exempt).
- Templates: `scripts/templates/scheduled-llm-session.yml` for LLM agents,
  `scripts/templates/jobs/<job>.yml` for `job:` agents (one per `JOBS` entry;
  the steps stay hand-written there). Placeholders: `__CRON__`,
  `__TIMEOUT_MINUTES__`, `__CONCURRENCY__`, `__PERMISSION_<NAME>__`,
  `__WORKFLOW_DISPATCH__`; an unknown or unset placeholder fails generation.
  `secrets.*` stay in the template steps, but must match the agent's `secrets`
  list exactly, and a job's workflow permissions must match its `permissions`.
- `trigger.schedule.inputs` (job agents) declares the `workflow_dispatch`
  inputs (`description`, `type: string|boolean`, `default`, `required`).
- To add a scheduled entry: add it to `agentic.yaml` (plus a template for a
  new `job:`), run `npm run generate`, commit the output.


Params (`key=value`) are only recognised when declared: a leading run after
the mention for comments (`@the-intern-bot codex model=x effort=high …`), or
anywhere in the text for Telegram. Everything else stays request text.

### Access and tokens

`access.repos` lists aliases from `repos:`, `$trigger.…` fields that are
trusted (the comment's repo, a branch capture, a typed manual parameter —
never free text) or `'*'` (every repo the installation covers). Each run
mints its installation token from exactly that list
(`scripts/mint-installation-token.js` with `ACCESS`, re-minted on the same
list by `scripts/refresh-gh-token.js`):

- `scope: read/write` → the installation's permissions on those repos;
- `scope: read` on every entry → `contents: read` (no pushes), with issues
  and pull requests still writable so the agent can report back. GitHub
  permissions are per token, so a list mixing scopes gets read/write on all
  of it.
- `when: $trigger.comment.param.<boolean>` grants an entry only when that
  declared boolean param is true.
- A branch capture used as a repo must be a declared alias (onboarding a
  project = adding it to `repos:`); owners outside `repos:`/`allowed_owners`
  are refused. Any unresolvable entry fails the run — never a partial scope.

### Agent-user isolation

Every agent-running job isolates the agent CLI and all target code (e.g.
devcontainer `postStartCommand`) from the root steps that hold
`APP_PRIVATE_KEY`/`DATA_REPO_TOKEN`/`TG_BOT_TOKEN`
(`scripts/setup-agent-isolation.sh`, issue #421):

- They run as `agent`, a user with no sudo/admin/wheel membership and a uid
  that owns neither `$GITHUB_WORKSPACE` nor the runner's command files
  (`$GITHUB_ENV` etc.) — the old `dev` user was uid 1001, which owns both on
  hosted runners, so even without sudo it could rename root-owned `scripts/`
  or append to `$GITHUB_ENV`. The step fails closed before any target code
  runs if the agent user has any sudo rule or can write any of those paths or
  a `PATH` directory (or an ancestor of one). Interactive devcontainers keep their sudo; only the
  ephemeral agent containers strip it. A `postStartCommand` that needs root
  (e.g. `sudo apt-get`) is deliberately unsupported.
- Root steps that run after target code execute from a root-owned snapshot
  of `scripts/` in `/opt/the-intern/trusted` (so does the long-running
  `refresh-gh-token.js`), and root-written agent-read files (the prompt, run
  scripts, the gh shim) live in root-owned `/opt/the-intern/run`, never /tmp.
  The run log lives at `/var/log/the-intern-run.log` (root-owned; /tmp keeps
  its sticky bit so root files there can't be swapped for symlinks).
- Before any root git command touches a checkout the agent could write
  (workspace backup, the Telegram convo commit),
  `scripts/harden-git-checkout.sh` rejects `.git/commondir`, deletes nested
  repos' `.git`, empties its hooks and replaces
  `.git/config` with a minimal root-owned one, so agent-set `core.fsmonitor`,
  filters, credential helpers or hooks never execute as root.
- Root steps treat every agent-written file as untrusted, including its
  type (issue #423). `scripts/lib/agent-file.js` is the only way they read
  one (session result, `review-findings.json`, `agent-actions.jsonl`,
  transcripts, Codex `auth.json`, `devcontainer.json`): it opens with
  `O_NOFOLLOW | O_NONBLOCK`, requires a single-link regular file whose opened
  descriptor resolves to exactly the requested path (no symlinked parent),
  and caps the size. Shell steps go through `scripts/read-agent-file.js`
  instead of `cat`/`jq`/`[ -f ]`. Saved summaries and crawl verdicts are
  passed through token redaction first.
- A prior run's workspace backup is agent-authored: the restore step runs
  after the isolation setup and applies the patches as the agent user
  (`RESTORE_AS_USER`); `manage-workspace-backup.js` refuses to apply them as
  root, and does its own fetch/clear in a scratch repository.
- The usage-limit poller never replays a stored dispatch as found: it
  rebuilds it from an allowlist of workflows, inputs and event types and
  pins the ref to the default branch (`rebuildDispatch` in
  `scripts/pending-retries-store.js`).
- `scripts/kill-agent-processes.sh` SIGKILLs every agent-user process after
  the agent step (and again in an `always()` backstop step), failing the job
  if anything survives; later secret-holding steps are then skipped.
- CI's `agent-isolation-check` job runs the setup inside the real
  `the-intern-dev` container on every push/PR and probes adversarially as the
  agent user.

Remaining exposure (by design, see issue #421's out-of-scope note): the job
that runs the agent still holds the App key in root step env while the agent
runs; moving the agent into a job that never holds the key is the stronger
long-term design.

### Prompts

`prompt:` (inline, `$repo`/`$issue_number`/`$trigger.…` interpolated) or
`prompt_file: {repo, path, ref?}` (fetched at run time with a read-only token
for that repo; `ref` pins it, otherwise the default branch is used; the
resolved sha is logged). `prompt_append` adds shared `snippets`. The runtime
parts (`scripts/assemble-prompt.js`) are appended after it: the token's
access list, the workspace-restore note, the inline-review-thread reply rule,
the `dispatch_agent` block, the declared actions, `instructions/shared-style.md`, the
prior-run summary, then `New request:` + the request text.

### Actions

An agent may only request what its `actions` declare. The agent runs
`node scripts/emit-action.js "<name>" key=value …`, which queues a line;
after the session, `scripts/execute-actions.js` validates each line against
the declaration (name, parameter types, the target agent's manual
parameters, repos inside the agent's access) and executes it with system
credentials. Today `dispatch_agent` is executable (→ `workflow_dispatch` of
`dispatcher.yml` with `agent` + `parameters`); a rejected action fails the
step and notifies.

### dispatch_agent: generic caller dispatch

External callers (e.g. specage) run the-intern agents with their own prompt
and get a callback; the-intern holds no caller-specific code. The caller fires
`dispatcher.yml` (`workflow_dispatch`, or `POST
/repos/TheDeepestSpace/the-intern/actions/workflows/dispatcher.yml/dispatches`)
with one input, `dispatch`, a JSON object:

| field | |
| --- | --- |
| `prompt` | `owner/repo:path@ref` (pinned; the ref is resolved to a sha, recorded in the run summary and log) — or inline text, only for callers with `inline_prompt: true`. The prompt is untrusted-but-allowlisted. |
| `repo`, `issue` / `pr` | all optional. `repo` is the target (read/write, must match the caller's `repos`); `issue` / `pr` need a `repo`. With `pr=N` the agent amends that PR's branch instead of opening a new PR. Without them, target details come from the prompt, within the granted `access`; no checkout, summary or 👀-style issue steps run, and the callback carries empty `pr` / `issue`. |
| `backend`, `model`, `effort` | optional, same values as comment params. |
| `access` | extra `[{repo, scope}]` grants (read / read/write), each within the caller's allowlist. The prompt-source repo gets read automatically. |
| `callback` | `{repo, workflow}` to fire when the run ends. |
| `context` | opaque JSON object, echoed back. |
| `attempt`, `max_attempts` | default 1 / 1. Echoed into `context` (and shown to the agent). Refused when `attempt > max_attempts` or `max_attempts` exceeds `dispatch.max_attempts`. |

**Allowlist** (`dispatch.callers` in `agentic.yaml`, reviewed via CODEOWNERS):
keyed by the GitHub login that fires the dispatch (`github.actor`, not
caller-controlled). Per caller: `repos` (targets; alias, `owner/repo` or
`owner/*`), `access` (extra grants and max scope; `repo: $target` = the dispatch's own target repo only), `callbacks`
(`{repo, workflow}`), `prompts` (`{repo, paths, refs}` globs) and
`inline_prompt`. Anything else is rejected before a run starts (the
`detect-image` job fails and Telegram is pinged; no callback is sent for a
refused dispatch). `the-intern-bot[bot]` itself is always refused, so the
bot's dispatches and callbacks never self-trigger.

**Callback**: the `callback` job (`if: always()`) fires `workflow_dispatch`
on `callback.repo/callback.workflow` (default branch) with string inputs
`status` (`success|failure|cancelled`), `run_url`, `pr`, `issue`, `branch`,
`head_sha` and `context` (echoed, incl. `attempt` / `max_attempts`).
`pr`/`branch`/`head_sha` are looked up best effort. The payload is a hint:
receivers must re-read GitHub state. Details live in the PR and the run.

**Auth setup**
- Callers need rights to dispatch workflows in this repo: a GitHub App
  installed here with *Actions: write* (its login, e.g. `specage-app[bot]`,
  is the allowlist key), or a user/token with write access.
- The the-intern App needs *Actions: write* on every callback repo and must
  be installed on the target and any `access` repos.
- Add the caller (and its repos, callbacks, prompt paths/refs) to
  `dispatch.callers`; the callback workflow must exist on the callback
  repo's default branch with a matching `workflow_dispatch` input set.

`specage=true` and the comment-time specage data grant were removed in favour
of this (callers pass `access` instead). Comment dispatch is unchanged.

### Relays: data-repo pushes -> a workflow elsewhere

Top-level `relays:` maps a push (repo, `branch` pattern with `@project` capture, `paths` globs, trusted `author`) to a `workflow_dispatch` on a workflow in another repo, with inputs `repo`, `sha`, `project`. The worker only relays (deduped per relay+repo+sha); all per-entry logic lives in that workflow. Loop avoidance: `author` plus `ignore_message_prefix` for pushes that only mark entries fired. The app needs `actions: write` on the workflow's repo.

### Deploying a change

1. Edit `agentic.yaml`, get the CODEOWNERS review, merge.
2. The worker is rebuilt by `deploy-worker.yml`: `scripts/bundle-agentic.js`
   validates the file and bundles it (plus the dependency-free
   `scripts/lib/agentic.js`) into `worker/src/agentic.generated.js`, which the
   worker routes every webhook through. An invalid file stops the deploy (and
   pings Telegram); the worker keeps serving the last valid bundle.
3. Workflows read the file from the checkout on every run; nothing else to
   deploy.

## Private action logs

Workflow steps write their output to `$LOG_FILE` instead of the public Actions log. A final `if: always()` step (`scripts/manage-run-log.js`) redacts known token patterns and secret env values, adds a small header (run URL, trigger, backend/model, target, timestamps, job status) and commits it to the `action-logs` branch of `the-intern-data` as `action-logs/<YYYY-MM-DD>/<run_id>-<attempt>-<target-slug>-<issue>.log`. Nothing is echoed, uploaded as an artifact or put in a step summary; push errors only warn. Covers dispatcher, specage, telegram-session and nightly-crawl.

The same step also uploads Claude Code session transcripts (`scripts/manage-claude-log.js`, issue #395) to the `claude-logs` branch of `the-intern-data`: every `*.jsonl` under `~/.claude/projects/<project>/` (main session plus `subagents/` sidechains), gzipped, as `<YYYY-MM-DD>/<target-slug>/<issue|no-issue>/<run_id>-<attempt>/<session>.jsonl.gz`. All lines, tool calls/inputs, models and per-turn `usage` are kept; oversized strings (tool results above 4 KB, tool inputs above 16 KB) are truncated, and secrets are redacted with the run-log redactor. Day directories older than 14 days are pruned (and the branch squashed) by the daily `cleanup-data-branches` workflow. Best-effort: failures only warn. Codex runs keep using `codex-logs`.

Retention: the daily `cleanup-data-branches` workflow runs `node scripts/manage-run-log.js --prune`, which deletes day directories older than 7 days and squashes the branch to one commit (force-push with a lease), so deleted logs don't linger in history.

### Live run status

Dispatcher runs are listed while in flight in the `<!-- runs:start -->`/`<!-- runs:end -->` section of `the-intern-data`'s `main` README (state in `run-status.json`): target (`owner/repo#N`), event type, agent, backend/model, start time, elapsed and Actions run link. `scripts/manage-run-status.js start` runs right after agent resolution and `end` runs under `always()`, so finished runs (any outcome) disappear; each update also drops runs whose Actions run is already completed (cancelled/killed ones) or older than 8h. Updates are workflow steps only (zero agent tokens), retry on push races, are best-effort, and nothing goes to the public log. Only `dispatcher.yml` is wired so far; other workflows can call the same script. Run titles are unchanged (private repo names must not leak).

## Merge-conflict auto-dispatch

GitHub has no "PR became unmergeable" webhook and computes `mergeable` lazily, so bot PRs are checked in stages after every push to a repo's default branch:

1. **Push webhook → worker** (`handlePush`): lists open PRs on that base by a `merge_conflict` `pr_authors` author and polls each one's mergeability briefly (`MERGEABLE_POLL_ATTEMPTS` × `MERGEABLE_POLL_DELAY_MS`, default 5 × 300 ms).
   - `dirty` → `merge_conflict` dispatch right away (routing + `max_runs_per_hour`).
   - settled and not dirty → skipped (`skip merge_conflict …: clean (<state>)` in the worker log).
   - still unknown → handed to the watcher (`…: unknown → watching`).
2. **Actions watcher** (`.github/workflows/mergeability-watch.yml`, `scripts/mergeability-watch.js`): one `mergeability_watch` run per PR. It polls the PR every 30 s for up to 10 min and sends the nightly crawl's `merge_conflict` dispatch if it turns `dirty` (or, at the timeout, if `mergeable` is still `false` while the state reads `unknown`; sent as `dirty`). It exits without dispatching if the PR settles clean, is closed/merged, its head or base changes, the base branch moves on (a newer push owns the PR), or no agentic.yaml agent accepts it. Still unknown at the timeout → logged, left to the nightly crawl.
   - Before sending it reserves the PR in the nightly crawl's conflict dedupe (keyed on the PR's head and base sha, so a newer push is not suppressed) and one slot of the agent's `max_runs_per_hour` from the worker's own KV counter (`POST /runs`, authenticated with the run's GitHub Actions OIDC token), so worker and watcher dispatches share one cap. No answer from the worker → no dispatch (fail closed; the nightly crawl still covers the PR).
3. **Nightly crawl** (below): last resort for anything still dirty.

The watcher is a plain script with no LLM and no PR checkout. It calls the GitHub API only, with a read-only App token scoped to the one target repo, plus the Actions token (`contents: write`) for the dispatch back to this repo. Payload fields are validated: the repo must be one the App is installed on, the PR number numeric. Concurrency is one run per (repo, PR), keyed by an opaque hash so private repo names stay out of the public UI and log, and a newer push cancels the older watch. Its `merge_conflict` goes through `dispatcher.yml` routing like the nightly crawl's.

| Name | Kind | Default | Purpose |
| --- | --- | --- | --- |
| `MERGEABLE_POLL_ATTEMPTS`, `MERGEABLE_POLL_DELAY_MS` | worker var | 5, 300 | Worker's short poll per PR |
| `MERGEABLE_WATCH_INTERVAL_SECONDS` | repo variable | 30 | Watcher poll interval |
| `MERGEABLE_WATCH_TIMEOUT_SECONDS` | repo variable | 600 | Watcher total duration (capped at 1500) |
| `RUNS_URL` | repo variable | — | Worker base URL (the watcher calls `<RUNS_URL>/runs`) |

## Nightly crawl (`.github/workflows/nightly-crawl.yml`)

Runs at 04:30 UTC (and on `workflow_dispatch`, with optional `repos` and
`dry_run` inputs) over every repo the GitHub App is installed on — the same
installation set the worker serves webhooks for. Three phases, all driven by
`scripts/nightly-crawl.js`:

1. **Conflict sweep** — bot-authored open PRs with `mergeable_state: dirty`
   get a `merge_conflict` `repository_dispatch` (the same payload the worker's
   push handler and the mergeability watcher send), unless a fix was already dispatched or the bot already
   commented about conflicts in the last 24h.
2. **Dependabot sweep** — one claude review agent per Dependabot PR
   (`review` matrix job, read-only token, no package execution) returns a
   JSON verdict `safe | suspicious` with reasons. The `act` job then:
   - **security** update (label `security`, "Dependabot security update" in
     the body, or an open Dependabot alert for the package) + safe + CI green
     → merged immediately;
   - **regular** update + safe + CI green → labeled `dep-confirmed` and
     commented; merged on a later run once ≥ 2 days have passed since that
     confirmation, re-checking CI and mergeability (and re-reviewing if the
     diff changed — a plain rebase keeps the clock);
   - **suspicious** → never merged; labeled `dep-suspicious` with the reasons
     in a comment, once per diff.

   Any Dependabot PR whose head commit has failing CI also gets one comment
   mentioning `@the-intern-bot` ("investigate and resolve if possible"). It is
   posted at most once per PR: a later crawl that finds the marker comment
   does nothing.

   Merges go through the plain PR merge API with the reviewed head SHA, so
   branch protection and required checks are respected, never bypassed.
   "CI green" means every check run on the head commit completed without
   failure and the combined status isn't failing; a commit with no checks at
   all is *not* green.
3. **Report** — a log of everything merged (repo, PR, package, from → to,
   security/regular, verdict summary) plus anything flagged, confirmed, or
   dispatched. Nothing is sent on a no-op night.

State (verdicts keyed by diff hash, confirmation timestamps, conflict
dedupe) persists on the `state/nightly-crawl` branch of the-intern-data via
`scripts/manage-nightly-crawl-state.js`, so the 2-day clock survives
between runs. Verdicts and the plan are also kept as run artifacts.

### Secrets and variables

| Name | Kind | Purpose |
| --- | --- | --- |
| `APP_ID`, `APP_PRIVATE_KEY` | secret (existing) | Enumerate installations and mint per-repo tokens |
| `DATA_REPO_TOKEN` | secret (existing) | Read/write the `state/nightly-crawl` state branch on the-intern-data |
| `CLAUDE_CODE_OAUTH_TOKEN` | secret (existing) | Review agent |
| `TG_BOT_TOKEN`, `TG_ADMIN_CHAT_ID` | secret (existing) | Telegram copy of the report + failure alerts |
| `REPORT_MENTION` | variable | GitHub login @-mentioned in the report comment (default `TheDeepestSpace`) |
| `NIGHTLY_MAX_REVIEWS` | variable | Cap on review agents per night (default 20; the rest wait for the next run) |
| `NIGHTLY_REVIEW_MODEL` | variable | Optional `--model` for the review agent |

### Worker auth config (required)

The Cloudflare worker **fails closed**: a missing, empty or blank-after-trim
value rejects the request (HTTP 500, logged as `misconfigured: <NAME>`)
instead of skipping the check. Set with `wrangler secret put <NAME>`. A `GET`
to the worker returns 503 listing the missing names (never values), 200 `ok`
when all are set.

| Name | Purpose |
| --- | --- |
| `WEBHOOK_SECRET` | GitHub webhook HMAC secret (every GitHub POST is verified) |
| `ALLOWED_USERS` | Comma-separated GitHub logins allowed to trigger comment/review agents (` , ` counts as empty) |
| `TG_WEBHOOK_SECRET` | Telegram `secret_token`, checked on `/telegram` |
| `ALLOWED_TG_USER_ID` | Numeric Telegram user id allowed to message the bot |
| `ALLOWED_TG_CHAT_ID` | Optional extra restriction to one chat id (leave unset to disable; a blank value fails closed) |

### App permissions needed on target repos

The dispatcher's existing grants already cover most of this; verify the App
has, on every installed repo: **Pull requests: write** (merge), **Contents:
write** (merge commit), **Issues: write** (labels and comments), **Checks:
read** and **Commit statuses: read** (CI-green check), **Metadata: read**.
Optional: **Dependabot alerts: read** — lets the crawl classify a PR as a
security update from the alerts API even when the `security` label was
stripped; without it the label/body heuristics are used alone. If the merge
API answers 403, the App is missing `pull_requests: write` or
`contents: write`; if 405, branch protection declined — both show up in the
report's error section rather than being bypassed.

## `models.json` — public backend/model list

The nightly `update-model-list.yml` also force-publishes `models.json` (single orphan commit, no history) to the `models` branch, fetchable from browsers:
`https://raw.githubusercontent.com/TheDeepestSpace/the-intern/models/models.json`

```json
{ "updated": "2026-01-02T03:04:05.000Z", "backends": { "claude": ["claude-..."], "codex": ["gpt-..."] } }
```

- `updated`: ISO8601 string. `backends`: object of backend name → non-empty, duplicate-free array of `model=` values.
- Backend names come from `agentic.yaml`; Claude models from `GET /v1/models`; codex models from the pinned CLI's `codex debug models` (visible entries), falling back to the **manual** list in `scripts/codex-models.manual.json`.
- Output is validated before pushing; a failed or empty result never overwrites the branch.

## Auto-reviewer for the-intern PRs

Every PR the bot opens or pushes to is reviewed by the *other* backend (Codex
reviews Claude PRs and vice versa), results land as one real PR review plus a
`the-intern review` check run, and blocking findings wake the author to fix them
(up to 3 rounds). Config: the `review:` block and the `reviewer` /
`reviewer_manual` agents in `agentic.yaml`.

**Flow**

1. **Trigger.** At the end of any bot session in `dispatcher.yml`,
   `scripts/trigger-pr-review.js` looks for open, non-draft, bot-authored PRs whose
   head was committed during the session (opened or pushed) and fires the
   `reviewer` agent for each (`workflow_dispatch`, system credentials). Reviewer
   sessions never trigger a review. `pr-review-gate.yml` also fires it when a bot PR
   is marked ready for review or pushed to by someone other than the bot.
2. **Prepare** (`scripts/prepare-review.js`, trusted, before the run). Skips (with a
   neutral check, so nothing hangs) closed/non-bot/uncovered PRs, drafts, and
   heads at the round limit; skips silently a head that was already reviewed.
   Otherwise claims the round (`scripts/manage-review-rounds.js`) and picks
   the reviewer: backend/model from `review.reviewers[<author backend>]` (author
   backend = the session's backend, else the #382 marker in the PR body). **Change
   the reviewer model by editing `model:` there.**
3. **Review** (`reviewer` agent). Read-only token: repo contents read, PR
   comment/review + checks write (`permissions:` in `agentic.yaml`, applied to the
   minted token). It never pushes; it reads the diff for correctness bugs and writes
   `/tmp/review-findings.json` with each finding labelled `blocking` or
   `non-blocking`. Reviewer runs skip the session summary/backup, so they never
   change the PR's persisted author backend.
4. **Post** (`scripts/post-review.js`, trusted, after the run). **One** PR review,
   event `COMMENT` (the bot authors the PRs, so GitHub would refuse a change
   request): summary in the body, an inline thread on each finding that sits on a
   diff line (others are listed in the body). Then the check run **`the-intern
   review`** via the API with the App token: red when there are blocking findings,
   green otherwise, findings as annotations. If the session produced nothing, the
   head moved on, or posting failed, a neutral result is posted instead.
5. **Auto-fix without extra infra.** When there are blocking findings and the round
   is below `review.max_rounds`, the harness appends one `@the-intern-bot` mention
   to the review body; the existing comment relay dispatches the `default` agent,
   which pushes a fix, which triggers the next round. Requires the bot
   (`the-intern-bot[bot]`) in the worker's `ALLOWED_USERS`. Only
   `buildReview` adds a mention; all model-written text (body, inline threads,
   annotations) goes through `sanitizeNoWake`, which breaks `@the-intern-bot`
   mentions and strips author markers. At the limit the review is posted
   **without** the mention, and the next attempt posts the one-time "review depth
   limit reached" comment (owner pinged) and a neutral check.
6. **Owner override.** `@the-intern-bot review` from the owner (optionally
   `backend=x model=y`) runs one more round past the limit and **resets the
   counter** (`reviewer_manual`).

**Check run on every PR.** `pr-review-gate.yml` posts a neutral "skipped" result on
human/non-bot PRs and `specage/*` PRs (own review process; list in
`review.skip_head_branches`), so a required check never hangs. Coverage is limited
to `review.repos`. Known gap: a bot PR whose head is moved without a bot session or
a human push event (e.g. a force-push by tooling) has no result until you comment
`@the-intern-bot review`.

**Loop safety.** The worker ignores failed check suites that belong to the bot's own
App, so a red `the-intern review` never fires `ci_fixer` around the round limit
(deploy the worker with this change).

**Required check on `main`** (one-time repo setting). It needs the repo
*Administration* permission, which the bot's installation token cannot read or
confirm from a session (`GET /branches/main/protection` returns 403), so treat it
as an owner step unless you have granted the App Administration: write.
Settings → Branches (or Rulesets) → require status check `the-intern review`
(leave the source as "any" if the skipped result comes from `GITHUB_TOKEN`, i.e.
for Dependabot/fork PRs), or:

```bash
gh api -X PATCH repos/TheDeepestSpace/the-intern/branches/main/protection/required_status_checks \
  -f strict=false -F 'contexts[]=the-intern review'   # add to the existing contexts
```

Logic is in `scripts/lib/pr-review.js` (round state: `review-rounds.json` on the
`review-rounds` branch of the-intern-data, keyed by `repo#pr`). A separate reviewer
App (so changes could be formally requested) is out of scope for now.
