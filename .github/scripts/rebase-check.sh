#!/usr/bin/env bash
# The PR branch must be rebased on the current master and contain no merge commits
# (semi-linear history, like GitLab's "merge commit with semi-linear history").
# Usage: rebase-check.sh <base-sha> <head-sha>
set -euo pipefail
BASE="$1" HEAD="$2"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }
if ! git merge-base --is-ancestor "$BASE" "$HEAD"; then
  behind="$(git rev-list --count "$HEAD..$BASE")"
  echo "::error::Branch is $behind commit(s) behind master. Run: git fetch origin && git rebase origin/master && git push --force-with-lease"
  exit 1
fi
merges="$(git rev-list --merges "$BASE..$HEAD")"
if [ -n "$merges" ]; then
  echo "::error::Branch contains merge commits ($(echo "$merges" | cut -c1-7 | paste -sd, -)). Rebase instead of merging master in."
  exit 1
fi
echo "Up to date with master, linear ($(git rev-list --count "$BASE..$HEAD") commits ahead)"
