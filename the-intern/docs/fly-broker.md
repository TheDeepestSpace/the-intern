# Fly.io broker for dispatched agents (issue #433)

Dispatched agents can read the Fly.io environment of the repo they work on
(logs, crashes, machine status, releases). With an explicit owner grant, they
can also run test apps and machines for their PR. They never get a Fly token.

## Design

- **Deterministic broker, no LLM.** The worker (`worker/src/fly.js`) holds one
  Fly token per registered org and runs a fixed menu of operations. The agent
  calls it through `intern-fly` (`scripts/intern-fly.js`).
- **Caller identity = the run's GitHub Actions OIDC token.** The worker checks
  it against GitHub's JWKS: RS256, `iss`, `aud`, `exp`, and this repo's
  `dispatcher.yml` on `refs/heads/main`. It then looks up the run by
  `run_id`/`run_attempt`. Two audiences:
  - `the-intern-fly-register`: minted only by the trusted
    "Register run with the Fly broker" step, before any target code runs.
    That step sends the run's target (repo, issue/PR, trigger, comment id),
    taken from the workflow's own resolution. The first registration of a run
    attempt wins.
  - `the-intern-fly`: the agent's token. A root loop
    (`fly-broker.js refresh`) rewrites it every 2 minutes into root-owned
    `$RUN_DIR/fly/token`. It is bound to the run, cannot register, and expires
    minutes after the run ends.
  `ACTIONS_ID_TOKEN_REQUEST_*` is stripped from the agent's environment, so
  the agent can't mint tokens for any audience.
- **Repo → org.** The worker reads `fly.org` from the target repo's
  `.the-intern/config.yaml` on its **default branch** (see
  [repo-config.md](repo-config.md)). That org must be listed for the repo in
  `agentic.yaml` `fly.orgs`, which the owner reviews. A repo cannot claim an
  unregistered org. No `fly:` key means no Fly access.
- **Default: read-only.** Ops: `info`, `apps`, `status`, `machines`,
  `machine`, `crash`, `logs`, `releases`. They work for any app in the org.
- **Elevated: owner grant only.** Write `fly=write` in the dispatch comment,
  e.g. `@the-intern-bot fly=write deploy a test server`. The worker fetches the
  comment itself and accepts the grant only if all of these hold:
  - the author is `fly.grant_user`, with `type: User`, and the comment was not
    posted via an App;
  - the comment is on the run's issue/PR, less than 12h old and never edited;
  - the run targets a PR (on a plain issue the run stays read-only).
  Bot- or App-authored comments never grant write. That covers interns
  dispatching interns and voice/phone sessions. Reviews, CI and dispatch
  triggers never grant write either. A grant lasts for that run only.
- **Write scope.** Only apps named `<prefix>-pr-<N>` or
  `<prefix>-pr-<N>-<suffix>`, where `N` is the run's PR. Ops: `app-create`,
  `app-destroy`, `machine-create`, `machine-start|stop|restart|destroy`,
  `machine-scale`. Caps come from `fly.limits`: `max_apps_per_pr`,
  `max_machines_per_pr`, `max_cpus`, `max_memory_mb`. There is no write path
  for machine `mounts` (volumes), `files`, `processes` (secret references),
  GPUs, secrets, or apps outside the prefix.
- **Network isolation.** `app-create` puts each PR's apps on their own private
  network (`intern-<prefix>-pr-<N>`), so test code can't reach the org's
  default network (production, shared databases). `machine-create` refuses apps
  on the default network, including PR apps made by other tooling.
- **Concurrent creates.** The per-PR caps are checked under a lock per org and
  PR (`FlyLock` Durable Object); an overlapping create gets `409`, retry it.
- **Asking for more.** A read-only agent that needs a write comments on its
  PR/issue (op, app, why) and stops. The owner re-dispatches with
  `fly=write`. The prompt tells the agent this.
- **Audit.** Every request writes one `fly-audit {...}` JSON line to the
  worker log, with run, attempt, repo, PR, level, op, app, status and result.
  Output is redacted: the org token and its parts, anything that looks like a
  credential, and values under secret-looking keys (`*_TOKEN`, `*_SECRET`,
  `DATABASE_URL`, …). Each run is rate limited by `fly.limits`
  `requests_per_minute` and `requests_per_run`.

## Setup

1. Create an org token: `fly tokens create org -o <org-slug>`.
2. Store it in the worker: `wrangler secret put FLY_TOKEN_<SLUG>`. The slug is
   upper-cased with `-` turned into `_`, e.g. `my-org` → `FLY_TOKEN_MY_ORG`.
3. Register the org in `agentic.yaml` in a PR:
   ```yaml
   fly:
     grant_user: TheDeepestSpace
     orgs:
       my-org: { repos: [tbgwaf] }
   ```
4. In the target repo's default branch, add to `.the-intern/config.yaml`:
   ```yaml
   fly:
     org: my-org
   ```
5. Set the repo variable `FLY_BROKER_URL` to the worker's base URL. Without
   it, the register step is skipped and no run gets Fly access.

PR apps follow the `<prefix>-pr-<N>` naming, so the repo's existing PR-close
janitors can clean them up.

## Usage (agent)

```
intern-fly info                       # level, org, PR prefix, limits
intern-fly apps
intern-fly status tbgwaf
intern-fly crash tbgwaf
intern-fly logs tbgwaf --limit 300 [--machine <id>] [--region iad]
intern-fly app-create tbgwaf-pr-12
intern-fly machine-create tbgwaf-pr-12 --config '{"image":"registry.fly.io/tbgwaf:pr-12","guest":{"cpus":1,"memory_mb":512}}'
```

Exit codes: 0 ok, 2 usage, 3 Fly not enabled for this run, 4 denied
(read-only or out of scope), 1 other errors.

## Scope of v1

Only `dispatcher.yml` runs get the broker. Specage, Telegram and scheduled
sessions don't.
