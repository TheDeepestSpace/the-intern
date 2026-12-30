#!/bin/bash
# Kill every process owned by $AGENT_USER (issue #421). Later workflow steps
# hold secrets (APP_PRIVATE_KEY, DATA_REPO_TOKEN, TG_BOT_TOKEN) in their env,
# so nothing the agent started may survive the "Run agent" step. /proc-based
# rather than pkill/pgrep, since procps may be missing from a custom target
# image. Exits non-zero (fail closed) if anything survives SIGKILL.
set -u

AGENT_USER="${AGENT_USER:-agent}"
if ! uid="$(id -u "$AGENT_USER" 2>/dev/null)"; then
  exit 0
fi

# True only when every thread is confirmed exited (Z/X). Zombies keep the uid,
# ignore SIGKILL and may never be reaped by the container's PID 1. A leader can
# be Z while other threads still run, and an unreadable state counts as alive.
is_exited() {
  local t line seen=""
  for t in "/proc/$1"/task/[0-9]*; do
    line="$(cat "$t/stat" 2>/dev/null)" || return 1
    case "${line##*) }" in Z*|X*) seen=1 ;; *) return 1 ;; esac
  done
  [ -n "$seen" ]
}

list_pids() {
  local p
  for p in /proc/[0-9]*; do
    if [ "$(stat -c %u "$p" 2>/dev/null || echo -1)" = "$uid" ]; then
      is_exited "${p#/proc/}" || echo "${p#/proc/}"
    fi
  done
}

for attempt in 1 2 3 4 5 6; do
  pids="$(list_pids)"
  if [ -z "$pids" ]; then
    exit 0
  fi
  for pid in $pids; do
    kill -KILL "$pid" 2>/dev/null || true
  done
  sleep 1
done

if [ -n "$(list_pids)" ]; then
  echo "::error::processes owned by $AGENT_USER survived SIGKILL; failing before secret-holding steps"
  exit 1
fi
