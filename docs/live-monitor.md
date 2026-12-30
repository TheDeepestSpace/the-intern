# Live agent monitor (wire contract)

`scripts/live-monitor.js` streams a compact view of what a running dispatcher
agent is doing to the private Actions dashboard (the-intern-more). GitHub's
job-logs endpoint returns 404 while a job runs, so the runner pushes the data
itself. This doc is the contract the dashboard ingest is built against.

## Runtime

- Started in the background by `dispatcher.yml` → `handle` → "Run agent", as
  **root**, from the trusted script copy (like `refresh-gh-token.js`). The agent
  runs as the sudo-less `$AGENT_USER` (`scripts/setup-agent-isolation.sh`, #421),
  so it never sees the OIDC request vars or the run token, and cannot read them
  from root's `/proc`. The runner injects the vars into every script step
  (`$GITHUB_ENV` cannot override them), so each step after the agent run `unset`s
  them first. That keeps them out of child processes' env, but is not a boundary
  against code running as root. `GITHUB_ENV`/`GITHUB_PATH` are also stripped from
  the agent.
- Killed with SIGTERM when the agent CLI exits. It then reads once more, queues
  `status: finished` and flushes. This is capped at about 10 s.
- Sources:
  - Claude: every `*.jsonl` under `/home/agent/.claude/projects/`, including
    `<session>/subagents/*.jsonl`. Events from subagents carry `"source": "subagent"`.
  - Codex: `/tmp/codex-events.jsonl` (`codex exec --json`). The dispatcher now
    passes `-c model_reasoning_summary="auto"`, so `reasoning` items show up.
- Files are opened with `O_NOFOLLOW` and must be owned by the agent uid, so the
  agent can't point the root reader at root-owned files.

## Configuration (repo variables)

| Variable | Meaning |
|---|---|
| `DASHBOARD_INGEST_URL` | Base URL, e.g. `https://dash.example`. Must be `https`. **Unset = no-op.** |
| `DASHBOARD_OIDC_AUDIENCE` | OIDC `aud`. Defaults to the origin of `DASHBOARD_INGEST_URL`. |
| `LIVE_MONITOR_LOCAL` | `1` = also append events as JSONL to `/var/log/live-monitor.jsonl` (root-owned), for testing without the dashboard. |

## Auth flow

1. The monitor requests a GitHub Actions OIDC token with `audience` =
   `DASHBOARD_OIDC_AUDIENCE`. Only `handle` has `id-token: write`.
2. `POST {DASHBOARD_INGEST_URL}/ingest/auth`
   - Header: `Authorization: Bearer <OIDC JWT>`
   - Body: `{"run_id": "123", "run_attempt": "1"}`
   - The dashboard must verify the signature against GitHub's JWKS, plus `iss`
     (`https://token.actions.githubusercontent.com`), `aud`,
     `repository == TheDeepestSpace/the-intern`,
     `job_workflow_ref` starting with
     `TheDeepestSpace/the-intern/.github/workflows/dispatcher.yml@refs/heads/main`,
     a fresh `iat`, and that `run_id`/`run_attempt` match the claims.
   - Response `200`: `{"token": "<opaque run token>", "expires_at": "<ISO 8601>"}`.
     The token should be bound to that run_id + run_attempt. If `expires_at` is
     missing, the monitor assumes 10 minutes. It re-auths 30 s before expiry.
3. `POST {DASHBOARD_INGEST_URL}/ingest/<run_id>`
   - Header: `Authorization: Bearer <run token>`
   - Body: see the batch schema below. Any 2xx counts as accepted.
   - On `401`, the monitor re-auths once per process and retries that batch.

## Batch schema

```json
{
  "run_id": "123",
  "run_attempt": "1",
  "repository": "TheDeepestSpace/the-intern",
  "seq": 0,
  "dropped": 0,
  "events": [
    { "ts": "2026-12-27T18:45:31.957Z", "type": "status", "status": "started", "backend": "claude" },
    { "ts": "…", "type": "thinking", "text": "Looking at the dispatcher wiring" },
    { "ts": "…", "type": "tool", "name": "Bash", "summary": "Run unit tests" },
    { "ts": "…", "type": "tool", "name": "Read", "summary": "", "source": "subagent" },
    { "ts": "…", "type": "status", "status": "finished" }
  ]
}
```

- `seq` counts up from 0 for each monitor process. `dropped` is the number of
  events discarded since the previous batch because of backpressure.
- Event types:
  - `status`: `status` is `started` or `finished`. `started` carries `backend`
    (`claude` or `codex`).
  - `thinking`: `text` holds a thinking summary or the latest assistant text.
    Codex sends `reasoning` and `agent_message` items here.
  - `tool`: `name` (≤ 64 chars) and `summary` (≤ 200 chars). `summary` is only
    the tool's own short `description` input (for example Bash's), and is often
    empty. Codex tools are `shell`, `<server>.<tool>` (MCP), `file_change`
    (`"N files"`), `web_search` and `todo_list`.
  - Optional `source: "subagent"` on Claude subagent events.
- No raw commands, arguments or output lines are ever sent (owner decision on #415).

## Limits

- Each string is redacted and then truncated to 200 chars (64 for `name`),
  with whitespace collapsed.
- Batches go out at most every 2 s, with up to 50 events per batch. The queue
  holds at most 200 events and drops the oldest first.
- Only one request is in flight at a time, with a 5 s timeout per request.
- Failures never fail or slow the agent. The first failure is logged once (to
  the private run log). An auth failure disables the sink, and so do 5 failed
  batches in a row.

## Redaction

Every string goes through `redactSecrets` from `manage-run-log.js` before it is
truncated. That covers known token shapes and the values of secret-looking env
vars. On top of that, `key=value` / `"key": "value"` secrets, URL credentials
and opaque blobs of 40+ chars are masked.

## Security notes

- `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` are
  stripped (`env -u`) from every `su` to the agent user in `dispatcher.yml`. The script-level
  `su` calls (`refresh-gh-token.js`, `run-devcontainer-poststart.js`) use an
  allowlisted env. `scripts/__tests__/live-monitor-wiring.test.js` enforces both.
- **Spoofing:** the agent can write into its own transcript or Codex event
  file, so it can put arbitrary content into *its own* run's monitor. It cannot
  reach other runs, because the run token is bound to run_id + run_attempt and
  is never visible to the agent. Treat monitor text as untrusted and render it as
  plain text.
- Anthropic WIF (`scripts/anthropic-wif-token.js`, audience
  `https://api.anthropic.com`): any job in this repo with `id-token: write` can
  mint a JWT for that audience. Pin the federation rule to
  `job_workflow_ref == TheDeepestSpace/the-intern/.github/workflows/update-model-list.yml@refs/heads/main`
  rather than only `repository`. This is a manual owner action in the
  Anthropic console.

## Follow-ups

- Wire the monitor into `telegram-session.yml`, `specage.yml`,
  `security-researcher.yml`, `dead-code-hunter.yml`, and any other agent workflows.
- Dashboard ingest and UI: the-intern-more PR #18.
