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

list_pids() {
  local p
  for p in /proc/[0-9]*; do
    if [ "$(stat -c %u "$p" 2>/dev/null || echo -1)" = "$uid" ]; then
      echo "${p#/proc/}"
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
