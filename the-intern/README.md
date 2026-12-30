# `the-intern` — coordinator executable

A self-contained single binary (Go, stdlib only) that acts as the coordinator
for the Telegram-style session flow, by **duplicating** the existing Telegram
coordinator logic (telegram-session.yml + the scripts it calls). It does not
replace or refactor that setup — dispatcher.yml, telegram-session, specage,
nightly-crawl and security-researcher stay as-is (issue #377). Once the binary
settles, a shared-engine extraction may be revisited.

Besides the one-shot `resolve`/`run` flow it serves a **persistent,
transport-independent session** (`session --stdio`, see below).

```
cd the-intern
go build -o the-intern .     # static single binary, no runtime deps
go test ./...
```

## Flow

```
trigger payload ──resolve──▶ run-config (single struct) ──run──▶ agent session
                                                          │
                                   memory (convo.md) ◀────┤────▶ reply/callbacks
```

### `resolve` — trigger → run-config

```
the-intern resolve --trigger telegram_payload.json --agent agent_def.json \
                   --out run-config.json --request-out clean_text.txt
```

- Parses the Telegram payload (Bot API `message` or the worker's forwarded
  `client_payload`): `chat.id ?? chat_id`, `text || caption`.
- Extracts declared `key=value` control tokens (`backend=` / `model=` /
  `effort=`) from **anywhere** in the text and removes them from the request —
  the same grammar as `matchAgent`'s telegram case in `scripts/lib/agentic.js`
  (fixture tests are goldens generated from that implementation).
- Resolves `$trigger.telegram.param.<name> | <fallback>` expressions for
  backend/model/effort, parses the timeout (`45m`, `360m`, …) from the agent
  definition — **no hardcoded timeout cap**; a missing timeout fails closed.
- The request text is untrusted: it is written to files only, never logged.

The agent definition is a JSON duplicate of the relevant `agentic.yaml` entry
(params, backend/model/effort expressions, timeout, access, prompt source,
memory, worker). agentic.yaml remains the source of truth for the Actions
path; this file is the explicit input contract for the binary.

### `run` — run-config → session

```
the-intern run --config run-config.json --message-file clean_text.txt
```

The resolved run-config struct is the **single input**: backend, model,
effort, timeout, access list, prompt source (repo/path/sha + fetched local
path), memory spec, callback config, worker config. Steps:

1. Open memory for the key (see below), read bounded prior context (last
   20 KiB of `convo.md`, cut on a line boundary).
2. Assemble the prompt exactly like telegram-session.yml: instructions
   (+ appended snippets) + shared style + prior context + new message.
3. Invoke the backend CLI (claude: `--output-format json`; codex: `exec
   --output-last-message`, normalized to the same `{result, is_error}`
   shape) under the configured timeout, writing `result.json`.
4. Fallback reply: if the session never sent anything (no sent-sentinel) and
   produced a clean answer, deliver it to the callback chat.
5. Persist memory (commit `convo.md`, push with the fetch-rebase retry loop).

### `session` — persistent stdio session

```
the-intern session --stdio [--config session-config.json]
```

Serves the NDJSON session protocol on stdin/stdout — initialization,
readiness, successive turns, progress, answers, interruption, graceful
shutdown. The full interface contract (request/event schema, example
exchanges, session config) is **[docs/session-protocol.md](docs/session-protocol.md)**.

Key properties (all covered by `internal/session` / `internal/backend` /
`internal/githubauth` tests):

- **Persistent backend conversation**: the same Claude conversation
  (`--resume <session_id>` from the stream-json result) or Codex thread
  (`codex exec resume <thread_id>`) and the same working directory across
  turns. The first turn carries instructions + bounded memory context; later
  turns send the message alone. Memory loads at initialize and checkpoints
  after every turn (or at shutdown, per config); shutdown always checkpoints.
- **Transport-independent**: no Telegram credentials, callbacks or
  Telegram-specific instructions — answers return through the protocol's
  `answer` event (`instructions/session.md` is the transport-neutral default
  instruction set).
- **Self-hosted GitHub auth**: with a `github` config block, installation
  tokens are minted and renewed (10-minute pre-expiry window) from
  env-provided `APP_ID`/`APP_PRIVATE_KEY` (+ optional `APP_INSTALLATION_ID`),
  scoped default-deny to the access list, and handed to the backend process
  per turn as `GH_TOKEN`/`GITHUB_TOKEN`. Managed auth **fails closed**:
  inherited `GH_TOKEN`/`GITHUB_TOKEN` are always stripped from the backend
  env, and a mint/renewal failure fails the turn (explicit `failure`) before
  any backend process spawns. The supervisor rule from `run` applies
  unchanged: holding the signing key requires an unprivileged `worker.user`,
  and the privileged denylist never reaches the backend.
- **Preflight validation gates `ready`**: initialization verifies the backend
  CLI executable, mints a first token when GitHub auth is configured, vets
  the worker identity (exists, non-root, not sudo-capable, distinct from a
  key-holding supervisor) and checks the worker can write and reach the
  workspace, `convo.md` and the credential dirs — a broken deployment fails
  its initialize, never its first turn.
- **Persistent backend credentials**: `state_dir` points
  `CLAUDE_CONFIG_DIR`/`CODEX_HOME` at `<state_dir>/claude` /
  `<state_dir>/codex` (0700, worker-owned), so independently provisioned
  Claude and Codex logins survive restarts on a mounted volume.
- **Reliable lifecycle**: interruption, parent termination (pdeathsig on
  Linux + stdin-closed fallback), stdin closure and signals all kill the
  active backend's whole process group (Setpgid + group SIGKILL + `WaitDelay`)
  and checkpoint memory on the way out. Backend failures are explicit: the
  `answer` event carries a `failure` field naming the cause (spawn error,
  non-zero exit, turn timeout).

WebSocket serving is intentionally not implemented; the protocol is
transport-agnostic so it can be added later.

### Session OCI image

The `session` Dockerfile target (published by docker-build.yml as
`ghcr.io/<owner>/<repo>-session`, tagged `latest` / `branch-*` / `sha-<commit>`,
binary version stamped with the commit SHA) layers onto the dev image
(`the-intern-dev`): the executable, the backend CLIs (claude/codex/gh from the
base), default instructions under `/opt/the-intern/instructions/`, a default
session config, and the entrypoint helper. Run it with a persistent state
volume:

```
docker run -i -v intern-state:/state ghcr.io/<owner>/<repo>-session:sha-<commit>
```

The image runs as **root**, acting as the privileged supervisor, and drops
every backend process to the baked-in `intern` worker user — genuinely
unprivileged (no sudo group; initialization refuses any sudo-capable worker).
The supervisor chowns `/state/memory`, `/state/claude` and `/state/codex` to
the worker at initialize and validates it can write them before `ready`.

The entrypoint prepares `/state` (credential dirs + a local-git default memory
workspace) and serves `session --stdio`; with arguments it runs the CLI
directly (`docker run … the-intern-session resolve …`). Override the config
with `THE_INTERN_SESSION_CONFIG=/path/to/config.json`, or enable managed
GitHub auth purely by env (`APP_ID`, `APP_PRIVATE_KEY`,
`THE_INTERN_GITHUB_ACCESS='[{"repo":"owner/repo","scope":"read/write"}]'`,
optional `APP_INSTALLATION_ID` / `THE_INTERN_GITHUB_API_BASE`).

`test/session-image/run.js` runs integration tests against every published
session image in CI (docker-build.yml `test_session_image`): worker
uid/groups/sudo, workspace + credential writability, token scoping,
fail-closed renewal, and initialize-time validation — asserted from inside
the backend process via a stub `claude` CLI. The same suite runs without
docker against a local binary (`sudo node test/session-image/run.js --binary
… --worker <sudo-less user>`).

### `send` / `react`

Ports of `scripts/send-telegram.js` and `scripts/react-telegram.js` so
sessions in Node-less containers can reply: MarkdownV2 conversion (golden
tests generated from the JS implementation), plain-text fallback on entity
parse errors, sent-sentinel, `ok:false` detection; reactions best-effort.

## Memory

`Memory` is a keyed interface (`internal/memory`): `Key`, `Dir`, `Context`,
`Persist`. Implementations: `chat` (convo.md on a git branch — the Telegram
store, key `telegram:<chat_id>`) and `none`. `issue` is declared in the spec
but not implemented yet (fails closed).

Workspace adoption: if the memory dir already exists it is **adopted** — used
in place and never deleted on close. A missing dir is cloned
(`--branch <branch> --single-branch`); with `adopt: true` a missing dir is an
error instead. The binary never deletes a workspace.

## Security model

- **Default-deny**: the access list is copied verbatim from the input agent
  definition; an absent list resolves to an *empty* list, never to the wide
  installation grant. The wide grant (`*`) only ever appears when the
  definition spells it out (as the telegram agent deliberately does).
- **No APP_PRIVATE_KEY in the agent path**: the binary takes already-minted
  scoped tokens via env. If `APP_PRIVATE_KEY` is present in its environment,
  `run` refuses to start unless a `worker.user` is configured (supervisor
  mode); either way a built-in denylist (`APP_PRIVATE_KEY`, `APP_ID`,
  `WEBHOOK_SECRET`, `DATA_REPO_PAT`, plus `worker.strip_env`) is stripped
  from the agent process env, and with `worker.user` set the agent runs under
  that unprivileged uid/gid.
- **Timeouts come from config** (resolved from the agent definition's
  duration), not a hardcoded cap.
- **No rate limiting here**: the worker's KV per-agent rate limit stays the
  only counter in the Actions path.

## Intentional differences from the existing flow

The existing Telegram flow is the source of truth; behavior is identical
except where listed:

1. **Backend fails closed**: an unknown `backend=` value is an error, and the
   value is lowercased first. (The workflow's `"$BACKEND" = "codex"` string
   test silently ran the claude path for `banana` or `CODEX`.)
2. **Attachments are not implemented in v1**: text/captions only; no
   photo/document download or prompt notes.
3. **Agent stderr is not folded into the result**: the workflow redirected
   `2>&1` into `result.json`; the binary keeps stderr on its own stderr and
   parses stdout as JSON.
4. **Out of process**: token minting/refresh, Codex auth.json
   restore/persist, usage-limit retry queueing (`handle-agent-outcome.js`),
   run-log upload, and git identity seeding stay with the caller (the
   workflow), as does creating the orphan `telegram` branch the first time.
5. **Model allowlist warnings** go to stderr; like `build-model-flag.js`, a
   model outside `^[a-zA-Z0-9._-]+$` is ignored (default model) rather than
   reaching the invocation — as a real argv element here, never a shell
   string. The resolved `effort` is carried in the config but not passed to
   the CLIs (the existing flow doesn't wire it either).
