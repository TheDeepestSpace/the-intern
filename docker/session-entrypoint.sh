#!/bin/sh
# Entrypoint for the the-intern session image.
#
# Runs as root: the-intern is the privileged supervisor (it alone sees
# APP_PRIVATE_KEY and mints scoped installation tokens) and every backend
# process is dropped to the unprivileged `intern` worker per the baked
# session-config.json. The session binary chowns the worker-writable paths
# (/state/memory, /state/claude, /state/codex) to the worker and refuses to
# emit `ready` unless the worker is genuinely unprivileged (no sudo-capable
# group) and can write them.
#
# With arguments: behaves like the `the-intern` CLI (`docker run … resolve …`).
# Without: prepares the mounted persistent state directory and serves the
# session protocol on stdio.
#
# GitHub App auth is enabled by environment, without a custom config:
#   APP_ID, APP_PRIVATE_KEY   app credentials (supervisor-only)
#   APP_INSTALLATION_ID       optional; looked up from the access list if unset
#   THE_INTERN_GITHUB_ACCESS  JSON access list, e.g.
#                             [{"repo":"owner/repo","scope":"read/write"}]
#   THE_INTERN_GITHUB_API_BASE  optional override (GHES / tests)
set -eu

STATE_DIR="${THE_INTERN_STATE_DIR:-/state}"
CONFIG="${THE_INTERN_SESSION_CONFIG:-/opt/the-intern/session-config.json}"

if [ "$#" -gt 0 ]; then
  exec the-intern "$@"
fi

# Persistent credential storage for the backend CLIs (the session also
# enforces this layout; doing it here keeps a fresh volume usable for a
# one-off `claude setup-token` / `codex login` provisioning run too).
mkdir -p "$STATE_DIR/claude" "$STATE_DIR/codex"
chmod 700 "$STATE_DIR/claude" "$STATE_DIR/codex"

# Default memory workspace: an adopted local git checkout on the volume. A
# remote-backed memory instead comes from a custom config.
if [ ! -d "$STATE_DIR/memory/.git" ]; then
  mkdir -p "$STATE_DIR/memory"
  git -C "$STATE_DIR/memory" init -q
  git -C "$STATE_DIR/memory" config user.name "the-intern"
  git -C "$STATE_DIR/memory" config user.email "the-intern@localhost"
  touch "$STATE_DIR/memory/convo.md"
  git -C "$STATE_DIR/memory" add convo.md
  git -C "$STATE_DIR/memory" commit -q -m "the-intern: initialize session memory"
fi

# Environment-driven config overlay: splice the GitHub access list (and
# optional API base) into the baked config so enabling managed auth does not
# require mounting a config file.
if [ -n "${THE_INTERN_GITHUB_ACCESS:-}" ]; then
  EFFECTIVE="$(mktemp /tmp/session-config.XXXXXX.json)"
  jq --argjson access "$THE_INTERN_GITHUB_ACCESS" \
     --arg api_base "${THE_INTERN_GITHUB_API_BASE:-}" \
     '.github = ({access: $access} + (if $api_base == "" then {} else {api_base: $api_base} end))' \
     "$CONFIG" > "$EFFECTIVE"
  CONFIG="$EFFECTIVE"
fi

exec the-intern session --stdio --config "$CONFIG"
