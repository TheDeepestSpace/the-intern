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
# commondir would make git take config and hooks from another directory.
[ ! -e "$gitdir/commondir" ] && [ ! -L "$gitdir/commondir" ] || fail "$gitdir/commondir exists"

# git recurses into nested repos (status, add) and obeys THEIR config, so drop
# their .git entries. Their contents were never part of this repo's backup.
find "$dir" -mindepth 2 -name .git -prune -exec rm -rf {} +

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
# Whole-value matches (not grep, which is per line): a newline must never pass.
[[ "$origin_url" =~ ^https://github\.com/[^[:cntrl:]]*$ ]] || origin_url=""
ref_re='^[A-Za-z0-9._/-]+$'
if [ "$branch_remote" != "origin" ] \
  || ! [[ "$branch_merge" =~ ^refs/heads/[A-Za-z0-9._/-]+$ ]] \
  || ! [[ "$head_ref" =~ $ref_re ]]; then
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
} > "$old"
# Preserved values go through git's own writer, which quotes and escapes them.
if [ -n "$origin_url" ]; then
  git config --file "$old" remote.origin.url "$origin_url"
  git config --file "$old" remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
fi
if [ -n "$branch_remote" ]; then
  git config --file "$old" "branch.$head_ref.remote" "$branch_remote"
  git config --file "$old" "branch.$head_ref.merge" "$branch_merge"
fi
chown root:root "$old"
chmod 0644 "$old"

echo "harden-git-checkout: sanitized $gitdir"
