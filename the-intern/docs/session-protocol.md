# the-intern session protocol (v1)

`the-intern session --stdio` serves a persistent, transport-independent
session: newline-delimited JSON **requests** on stdin, newline-delimited JSON
**events** on stdout. Diagnostics (including the backend CLI's stderr) go to
stderr and are never part of the protocol stream.

One session = one backend conversation (the same Claude conversation / Codex
thread, resumed each turn), one working directory, one memory. The protocol
version is announced in the `ready` event; a client must treat an unknown
version as incompatible.

## Requests (client → server)

One JSON object per line. `id` is an opaque client-chosen string echoed on the
events the request produces.

| type | fields | meaning |
|---|---|---|
| `initialize` | `id`, `config`? | Must be first. `config` (a [session config](#session-config)) is required unless the server was started with `--config`. Produces `ready` or `error`. A failed initialize leaves the session uninitialized; the client may retry. |
| `turn` | `id`, `message` | Run one turn. Rejected while another turn is active. |
| `interrupt` | `id` | Cancel the active turn; its backend process group is killed. Rejected when no turn is active. |
| `shutdown` | `id` | Graceful shutdown: interrupts any active turn, checkpoints memory, emits `shutdown`, exits 0. |

Closing stdin, SIGINT/SIGTERM/SIGHUP, and (on Linux) the parent process dying
all behave like `shutdown` with a different `reason`.

## Events (server → client)

One JSON object per line.

| event | fields | meaning |
|---|---|---|
| `ready` | `id`, `protocol`, `backend`, `model`, `memory_key`, `workdir`, `version` | Initialization finished; memory is loaded. `ready` is only emitted after the preflight validation passed: the backend CLI executable is on PATH, the GitHub auth configuration minted a first token, the worker identity is vetted (exists, non-root, no sudo-capable group membership, distinct from a key-holding supervisor), and the worker can write (and reach) the workdir, the memory dir and file, and the credential directories. Any of these failing produces `error` instead — a broken deployment fails its initialize, never its first turn. |
| `turn_started` | `id`, `turn` | The turn was accepted; `turn` numbers start at 1. |
| `progress` | `id`, `turn`, `stage`, `data`? | Turn progress. `stage` is one of `backend_started`, `backend_event` (`data` carries one raw backend stream event verbatim), `conversation_restarted` (the backend conversation id was lost; this turn re-sent full context). |
| `checkpoint` | `turn`, `ok`, `message`? | A memory checkpoint ran (`message` carries the error when `ok` is false). Reported **before** the turn's terminal event. |
| `answer` | `id`, `turn`, `result`, `is_error`, `failure`?, `duration_ms` | The turn's answer. `is_error: true` with `failure` set means an explicit backend/infrastructure failure (spawn error, non-zero exit, turn timeout); without `failure`, the backend itself reported the error. |
| `interrupted` | `id`, `turn` | The turn was interrupted; no answer will follow. |
| `error` | `id`?, `message` | A rejected or failed request (bad config, turn while busy, malformed line, unknown type). Session-fatal only for nothing: the client may continue. |
| `shutdown` | `reason`, `ok` | Final event. `reason`: `client_request`, `stdin_closed`, or `signal:<name>`. `ok` is the final memory checkpoint's outcome. |

**Terminal-event guarantee:** `answer`, `interrupted`, or a turn-scoped
`error` is always the last event of its turn, and the server is ready for the
next `turn` request the moment it is written.

## Session config

```jsonc
{
  "name": "my-session",              // optional, used in checkpoint commit messages
  "backend": "claude",               // claude | codex | agy (required)
  "model": "claude-fable-5",         // optional; CLI default when omitted
  "effort": "high",                  // optional, informational
  "turn_timeout_seconds": 2700,      // required > 0 (timeouts come from config)
  "instructions": "...",             // inline instructions, or:
  "instructions_file": "/opt/the-intern/instructions/session.md",
  "prompt_append": ["extra snippet"],
  "workdir": "/work",                // default: the memory dir, else "."
  "memory": {                        // same keyed memory as `run` (chat | none)
    "kind": "chat", "key": "session:demo", "dir": "/state/memory",
    "file": "convo.md", "remote": "https://…", "branch": "session-demo", "adopt": true
  },
  "checkpoint": "turn",              // turn (default) | shutdown
  "state_dir": "/state",             // persistent credential storage (see below)
  "worker": { "user": "worker", "strip_env": ["EXTRA_SECRET"] },
  "github": {                        // optional self-hosted GitHub App auth
    "access": [ { "repo": "owner/repo", "scope": "read/write" } ],
    "installation_id": "12345",      // optional; looked up from access when omitted
    "permissions": { "contents": "write" }  // optional explicit override
  }
}
```

Unknown fields are rejected (fail closed).

- **Memory** is loaded at initialize (the first turn's prompt carries the
  bounded prior context) and checkpointed after every turn (`checkpoint:
  "turn"`) or only at shutdown (`"shutdown"`); the shutdown checkpoint always
  runs either way. The memory file merges with git's union driver, so a
  concurrent writer's appends and ours are both kept; a sync that still
  fails is aborted (never left mid-rebase), logged to stderr and reported as
  `checkpoint` with `ok: false`, and the commit is retried next checkpoint.
- **`state_dir`** makes backend credentials persistent: the session creates
  `<state_dir>/claude` and `<state_dir>/codex` (0700, chowned to the worker
  when running as a root supervisor) and points `CLAUDE_CONFIG_DIR` /
  `CODEX_HOME` there for the backend process. Provision once (e.g. `claude
  setup-token` / `codex login` with those variables set, or restore a
  `CODEX_AUTH_JSON`-style backup into `<state_dir>/codex/auth.json`) and the
  credentials survive container restarts via the mounted volume.
- **`github`** turns on *managed* installation-token minting and renewal from
  the environment: `APP_ID` + `APP_PRIVATE_KEY` (PEM or base64 PEM), optional
  `APP_INSTALLATION_ID`. The token is scoped to the `access` list
  (default-deny: an empty list refuses to mint; read-only lists get the
  reduced permission set), renewed automatically when within 10 minutes of
  expiry, and handed to the backend process as `GH_TOKEN`/`GITHUB_TOKEN` at
  the start of every turn. Managed auth **fails closed**: inherited
  `GH_TOKEN`/`GITHUB_TOKEN` values are always stripped from the backend env,
  and a mint/renewal failure fails the turn with an explicit
  `answer.failure` before any backend process is spawned — the backend never
  runs on ambient or stale credentials. Privilege separation is preserved:
  whenever `APP_PRIVATE_KEY` is in the environment, `worker.user` must name
  an unprivileged user; the signing key (and `APP_ID`, `WEBHOOK_SECRET`,
  `DATA_REPO_PAT`, plus `worker.strip_env`) never reaches the backend.
- **`worker.user`** names the unprivileged user every backend process runs
  as (a root supervisor switches uid; a non-root supervisor may only name
  itself). Initialization refuses a worker that is uid 0, shares a
  key-holding supervisor's uid, or belongs to a sudo-capable group
  (`sudo`/`wheel`/`admin`/`root`) — and verifies the worker can write and
  reach the workspace, the memory file and the credential directories —
  before `ready` is emitted. A root supervisor chowns the memory workspace
  and credential directories to the worker at initialize, rebuilds the
  worker-writable `.git/config` from inert values before each checkpoint's
  git commands, and hands the workspace back to the worker after every
  checkpoint, successful or not.
- **Transport independence:** no Telegram credentials, callbacks, or
  Telegram-specific instructions are involved; the answer comes back through
  the `answer` event. (`TG_BOT_TOKEN` etc. are simply unused.)

## Example exchange

```
→ {"type":"initialize","id":"i-1","config":{"backend":"claude","turn_timeout_seconds":2700,"memory":{"kind":"none"}}}
← {"event":"ready","id":"i-1","protocol":1,"backend":"claude","memory_key":"none","workdir":".","version":"1.2.3"}
→ {"type":"turn","id":"t-1","message":"What does internal/memory do?"}
← {"event":"turn_started","id":"t-1","turn":1}
← {"event":"progress","id":"t-1","turn":1,"stage":"backend_started"}
← {"event":"progress","id":"t-1","turn":1,"stage":"backend_event","data":{"type":"system","subtype":"init","session_id":"abc"}}
← {"event":"progress","id":"t-1","turn":1,"stage":"backend_event","data":{"type":"assistant","message":{}}}
← {"event":"checkpoint","turn":1,"ok":true}
← {"event":"answer","id":"t-1","turn":1,"result":"It is the keyed conversation-continuity interface…","is_error":false,"duration_ms":8412}
→ {"type":"turn","id":"t-2","message":"And who calls it?"}
← {"event":"turn_started","id":"t-2","turn":2}
← …progress…
← {"event":"checkpoint","turn":2,"ok":true}
← {"event":"answer","id":"t-2","turn":2,"result":"…","is_error":false,"duration_ms":5120}
→ {"type":"turn","id":"t-3","message":"Refactor everything."}
← {"event":"turn_started","id":"t-3","turn":3}
→ {"type":"interrupt","id":"x-1"}
← {"event":"checkpoint","turn":3,"ok":true}
← {"event":"interrupted","id":"t-3","turn":3}
→ {"type":"shutdown","id":"s-1"}
← {"event":"shutdown","reason":"client_request","ok":true}
```

A backend failure is explicit:

```
← {"event":"answer","id":"t-4","turn":4,"result":"","is_error":true,"failure":"codex exited: exit status 1","duration_ms":220}
```

## Transports

stdio is the only transport in this build. The protocol is
transport-agnostic by design (one JSON object per message, no stdio-specific
framing), so a WebSocket server can carry the same messages later.

## The session image

`ghcr.io/thedeepestspace/the-intern-session` (Dockerfile target `session`)
serves this protocol as its entrypoint and ships the supervisor/worker split
preconfigured:

- The container runs as **root**: `the-intern` is the privileged supervisor
  (it alone sees `APP_PRIVATE_KEY`, mints scoped tokens, owns the `/state`
  layout) and drops every backend process to the **`intern`** worker user,
  which is genuinely unprivileged — no sudo group, and initialization refuses
  to come up if the configured worker ever is sudo-capable.
- Mount a volume at `/state` for persistent memory
  (`/state/memory/convo.md`) and backend credentials (`/state/claude`,
  `/state/codex`); the supervisor chowns these to the worker at initialize.
- Managed GitHub auth is enabled purely by environment — `APP_ID`,
  `APP_PRIVATE_KEY`, optional `APP_INSTALLATION_ID`, plus
  `THE_INTERN_GITHUB_ACCESS` (the JSON `access` list, e.g.
  `[{"repo":"owner/repo","scope":"read/write"}]`) and optionally
  `THE_INTERN_GITHUB_API_BASE` (GHES/tests). The entrypoint splices these
  into the baked config; a fully custom config can instead be mounted and
  pointed at with `THE_INTERN_SESSION_CONFIG`.
- `test/session-image/run.js` (run in CI against every published image by
  docker-build.yml) verifies the contract end to end: the worker's uid,
  groups and sudo access, workspace/convo.md/credential-dir writability,
  token scoping, fail-closed renewal, and the initialize-time validation.
