#!/bin/bash
# Creates the isolated agent user and the trusted root-owned script copy for
# the agent-running workflows (issue #421; supersedes #351/#350).
#
# Must run as root, after the agent-infra checkout (and any npm ci) but before
# ANY target code runs (devcontainer postStartCommand, the agent CLI). It:
#
#   1. creates $AGENT_USER with a uid that owns neither $GITHUB_WORKSPACE nor
#      the runner command files ($GITHUB_ENV and friends) — the old `dev` user
#      was uid 1001, the same uid that owns both on hosted runners, which let
#      it rename root-owned directories (scripts/) inside the workspace even
#      without sudo — and with no supplementary groups (no sudo/admin/wheel);
#   2. strips blanket sudoers rules in this (ephemeral) container — the image
#      keeps sudo for interactive devcontainer use; agent runs never get it;
#   3. restores the sticky bit on /tmp (the dev image's `chmod -R 777 /tmp`
#      dropped it, letting any user replace root-created files such as the
#      old /tmp/run.log with symlinks for root to append through);
#   4. snapshots scripts/ (+ node_modules, package.json, instructions/) into
#      root-owned $TRUSTED_DIR, outside every agent-writable path, for every
#      root step that runs after target code (and for the long-running
#      refresh-gh-token.js helper);
#   5. creates root-owned $RUN_DIR for root-written, agent-read run files
#      (prompt, run scripts, gh shim) so root never writes through a path the
#      agent user could have pre-created as a symlink;
#   6. drops group/other write on the runner command files; then
#   7. fails closed: aborts if $AGENT_USER has any sudo rule, or can write the
#      trusted copy, the run dir, the workspace, the runner command files, a
#      PATH directory or any ancestor directory of them.
set -euo pipefail

AGENT_USER="${AGENT_USER:-agent}"
TRUSTED_DIR="${TRUSTED_DIR:-/opt/the-intern/trusted}"
RUN_DIR="${RUN_DIR:-/opt/the-intern/run}"
# The agent-infra checkout this script itself lives in (…/scripts/..).
INFRA_DIR="${INFRA_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

fail() { echo "::error::agent-isolation: $*"; exit 1; }

[ "$(id -u)" = "0" ] || fail "must run as root"
case "$TRUSTED_DIR" in /tmp/*|"${GITHUB_WORKSPACE:-/nonexistent}"/*) fail "TRUSTED_DIR must live outside /tmp and the workspace";; esac
case "$RUN_DIR" in /tmp/*|"${GITHUB_WORKSPACE:-/nonexistent}"/*) fail "RUN_DIR must live outside /tmp and the workspace";; esac

# Runner command files for this step. Later steps get fresh files in the same
# directory, so the directory itself is what the checks below must also cover.
CMD_FILES=()
for v in GITHUB_ENV GITHUB_PATH GITHUB_OUTPUT GITHUB_STATE GITHUB_STEP_SUMMARY; do
  f="${!v:-}"
  if [ -n "$f" ] && [ -e "$f" ]; then CMD_FILES+=("$f"); fi
done
CMD_DIR=""
if [ "${#CMD_FILES[@]}" -gt 0 ]; then CMD_DIR="$(dirname "${CMD_FILES[0]}")"; fi

# Uids the agent user must never get: root, and the owners of the workspace,
# its parent and the runner command files (uid 1001 on hosted runners).
forbidden_uids=" 0 "
add_owner() { if [ -n "$1" ] && [ -e "$1" ]; then forbidden_uids="$forbidden_uids$(stat -c %u "$1") "; fi; }
add_owner "${GITHUB_WORKSPACE:-}"
if [ -n "${GITHUB_WORKSPACE:-}" ]; then add_owner "$(dirname "$GITHUB_WORKSPACE")"; fi
add_owner "$CMD_DIR"
for f in ${CMD_FILES[@]+"${CMD_FILES[@]}"}; do add_owner "$f"; done

is_forbidden() { case "$forbidden_uids" in *" $1 "*) return 0;; *) return 1;; esac; }

if id -u "$AGENT_USER" >/dev/null 2>&1; then
  uid="$(id -u "$AGENT_USER")"
  if is_forbidden "$uid"; then
    fail "existing user $AGENT_USER has uid $uid, which owns runner-controlled files; refusing to run"
  fi
  usermod -G '' "$AGENT_USER" 2>/dev/null || true
else
  uid=61000
  while getent passwd "$uid" >/dev/null || is_forbidden "$uid"; do uid=$((uid + 1)); done
  useradd --create-home --shell /bin/bash --uid "$uid" "$AGENT_USER"
fi
for g in sudo admin wheel; do gpasswd -d "$AGENT_USER" "$g" >/dev/null 2>&1 || true; done

# The home dir may pre-exist root-owned (e.g. a root step created
# $CODEX_HOME under it before this ran). Safe to chown -R here: this script
# runs before any target code, so nothing untrusted lives there yet.
AGENT_HOME_DIR="$(getent passwd "$AGENT_USER" | cut -d: -f6)"
if [ -n "$AGENT_HOME_DIR" ]; then
  mkdir -p "$AGENT_HOME_DIR"
  chown -R "$AGENT_USER:$AGENT_USER" "$AGENT_HOME_DIR"
fi

# Strip blanket/group sudoers rules in this container (reused from PR #351).
# Interactive devcontainers keep sudo because this never touches the image.
for f in /etc/sudoers /etc/sudoers.d/*; do
  [ -f "$f" ] || continue
  sed -i -E "/^[[:space:]]*(%sudo|%admin|%wheel|dev|ALL|${AGENT_USER})([[:space:]]|$)/d" "$f" || true
done

chmod 1777 /tmp || true

# Trusted copy for every root step that runs after target code. /opt is
# root-owned in the base images; the fail-closed ancestor checks below catch
# a custom image where it is not.
rm -rf "$TRUSTED_DIR" "$RUN_DIR"
mkdir -p "$TRUSTED_DIR" "$RUN_DIR"
cp -a "$INFRA_DIR/scripts" "$TRUSTED_DIR/scripts"
if [ -f "$INFRA_DIR/package.json" ]; then cp -a "$INFRA_DIR/package.json" "$TRUSTED_DIR/package.json"; fi
if [ -d "$INFRA_DIR/node_modules" ]; then cp -a "$INFRA_DIR/node_modules" "$TRUSTED_DIR/node_modules"; fi
if [ -d "$INFRA_DIR/instructions" ]; then cp -a "$INFRA_DIR/instructions" "$TRUSTED_DIR/instructions"; fi
chown -R root:root "$TRUSTED_DIR" "$RUN_DIR"
chown root:root "$(dirname "$TRUSTED_DIR")"
chmod -R go-w "$TRUSTED_DIR"
chmod go-w "$(dirname "$TRUSTED_DIR")"
chmod 0755 "$RUN_DIR"

# Runner command files: root appends to these; the agent user must not.
if [ -n "$CMD_DIR" ]; then
  chmod go-w "$CMD_DIR" 2>/dev/null || true
  for f in ${CMD_FILES[@]+"${CMD_FILES[@]}"}; do chmod go-w "$f" 2>/dev/null || true; done
fi

# ---- fail-closed verification, all probed as $AGENT_USER ----
if su "$AGENT_USER" -s /bin/bash -c 'sudo -n true' >/dev/null 2>&1; then
  fail "$AGENT_USER can still run passwordless sudo"
fi
# `sudo -n true` misses command-restricted grants (e.g. via a primary group), so
# also ask, as root, whether the agent user may run anything at all.
if command -v sudo >/dev/null 2>&1; then
  grants="$(LC_ALL=C sudo -l -U "$AGENT_USER" 2>&1)" || fail "cannot list sudo rules for $AGENT_USER: $grants"
  case "$grants" in *"may run the following commands"*) fail "$AGENT_USER still has sudo rules";; esac
fi
[ -k /tmp ] || fail "/tmp has no sticky bit; root-created files there could be replaced"

# Every path here, and every ancestor directory of it, must be unwritable by
# the agent user — write access to an ancestor allows renaming the whole tree
# out from under a later root step.
declare -A seen=()
PROBE=()
walk_up() {
  local p="$1"
  while :; do
    if [ -z "${seen[$p]:-}" ]; then seen[$p]=1; PROBE+=("$p"); fi
    if [ "$p" = "/" ]; then break; fi
    p="$(dirname "$p")"
  done
}
# Both the path as written and where its symlinks really lead.
add_path() {
  if [ -z "$1" ] || [ ! -e "$1" ]; then return 0; fi
  walk_up "$1"
  walk_up "$(readlink -f "$1")"
}
add_path "$TRUSTED_DIR"
add_path "$TRUSTED_DIR/scripts"
add_path "$TRUSTED_DIR/scripts/mint-installation-token.js"
add_path "$RUN_DIR"
add_path "${GITHUB_WORKSPACE:-}"
if [ -n "${GITHUB_WORKSPACE:-}" ]; then add_path "$GITHUB_WORKSPACE/scripts"; fi
add_path "$CMD_DIR"
for f in ${CMD_FILES[@]+"${CMD_FILES[@]}"}; do add_path "$f"; done

# Later root steps resolve bash, node and git through this PATH. A missing
# entry counts as its nearest existing ancestor, where it could be created.
case ":$PATH:" in *::*) fail "PATH has an empty entry";; esac
IFS=: read -r -a path_dirs <<< "$PATH"
for d in "${path_dirs[@]}"; do
  case "$d" in /*) ;; *) fail "PATH has a relative entry: $d";; esac
  while [ ! -e "$d" ]; do d="$(dirname "$d")"; done
  add_path "$d"
done

WRITABLE="$(su "$AGENT_USER" -s /bin/bash -c 'for p in "$@"; do [ -w "$p" ] && echo "$p"; done; true' probe "${PROBE[@]}")"
if [ -n "$WRITABLE" ]; then
  fail "agent user can write paths that must stay root/runner-controlled: $(echo "$WRITABLE" | tr '\n' ' ')"
fi

echo "agent-isolation: user $AGENT_USER (uid $uid) isolated; trusted scripts at $TRUSTED_DIR"
