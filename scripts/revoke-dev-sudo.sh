#!/bin/bash
# Run as root before the agent starts (issue #350). The images grant `dev`
# passwordless sudo for interactive devcontainer use, but the agent runs as
# `dev` while refresh-gh-token.js runs as root holding APP_PRIVATE_KEY in its
# env — sudo would let the agent read that env (or mint broader tokens).
# Revoke every sudo path for dev; fail closed if it still works.
set -u
if id -u dev >/dev/null 2>&1; then
  gpasswd -d dev sudo >/dev/null 2>&1 || true
  gpasswd -d dev admin >/dev/null 2>&1 || true
fi
# Drop the blanket group rule (and any dev-specific one) from sudoers and drop-ins.
for f in /etc/sudoers /etc/sudoers.d/*; do
  [ -f "$f" ] || continue
  sed -i -E '/^[[:space:]]*(%sudo|%admin|dev)[[:space:]]/d' "$f"
done
if su dev -c 'sudo -n true' >/dev/null 2>&1; then
  echo "::error::dev user still has passwordless sudo after revocation; aborting before the agent starts"
  exit 1
fi
echo "Revoked sudo for dev."
