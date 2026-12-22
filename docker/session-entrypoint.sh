#!/bin/sh
# Entrypoint for the the-intern session image.
#
# With arguments: behaves like the `the-intern` CLI (`docker run … resolve …`).
# Without: prepares the mounted persistent state directory and serves the
# session protocol on stdio.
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

exec the-intern session --stdio --config "$CONFIG"
