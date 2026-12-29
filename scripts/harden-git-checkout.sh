#!/bin/bash
# Run as root before any root git command touches a checkout the agent user
# can write (issue #421). After the agent has run, .git/config and .git/hooks
# in that checkout are attacker-controlled, and git executes commands they
# name: core.fsmonitor on status, filter.*.clean on add, credential helpers /
# http proxies / url rewrites on fetch and push, hooks on commit. This
# verifies .git is a real directory, empties the hooks dir, and replaces
# .git/config with a minimal root-owned one, preserving only a validated
# https://github.com/ origin URL and the current branch's origin upstream
# (manage-workspace-backup.js's preferred ahead-base).
set -euo pipefail

dir="${1:?usage: harden-git-checkout.sh <checkout-dir>}"
fail() { echo "::error::harden-git-checkout: $*"; exit 1; }

[ -d "$dir" ] || fail "$dir is not a directory"
gitdir="$dir/.git"
[ ! -L "$gitdir" ] || fail "$gitdir is a symlink"
[ -d "$gitdir" ] || fail "$gitdir is not a directory (gitfile indirection is not allowed here)"

rm -rf "$gitdir/hooks"
mkdir -p "$gitdir/hooks"
chown root:root "$gitdir/hooks"

old="$gitdir/config"
origin_url=""
branch_remote=""
branch_merge=""
head_ref=""
if [ -f "$old" ] && [ ! -L "$old" ]; then
  # `git config --file` parses the file without repo context — nothing from
  # the untrusted checkout executes here.
  origin_url="$(git config --file "$old" --get remote.origin.url 2>/dev/null || true)"
  if [ -f "$gitdir/HEAD" ] && [ ! -L "$gitdir/HEAD" ]; then
    head_ref="$(sed -n 's#^ref: refs/heads/##p' "$gitdir/HEAD" | head -n1)"
  fi
  if [ -n "$head_ref" ]; then
    branch_remote="$(git config --file "$old" --get "branch.$head_ref.remote" 2>/dev/null || true)"
    branch_merge="$(git config --file "$old" --get "branch.$head_ref.merge" 2>/dev/null || true)"
  fi
fi
case "$origin_url" in
  https://github.com/*) : ;;
  *) origin_url="" ;;
esac
if [ "$branch_remote" != "origin" ] \
  || ! printf '%s' "$branch_merge" | grep -Eq '^refs/heads/[A-Za-z0-9._/-]+$' \
  || ! printf '%s' "$head_ref" | grep -Eq '^[A-Za-z0-9._/-]+$'; then
  branch_remote=""
  branch_merge=""
fi

rm -f "$old" "$gitdir/config.worktree"
{
  echo "[core]"
  echo "	repositoryformatversion = 0"
  echo "	filemode = true"
  echo "	bare = false"
  echo "	logallrefupdates = true"
  if [ -n "$origin_url" ]; then
    echo "[remote \"origin\"]"
    echo "	url = $origin_url"
    echo "	fetch = +refs/heads/*:refs/remotes/origin/*"
  fi
  if [ -n "$branch_remote" ]; then
    echo "[branch \"$head_ref\"]"
    echo "	remote = $branch_remote"
    echo "	merge = $branch_merge"
  fi
} > "$old"
chown root:root "$old"
chmod 0644 "$old"

echo "harden-git-checkout: sanitized $gitdir"
