#!/usr/bin/env bash
# Blocks files that must never reach master: local tooling, logs, env files, keys, database
# backups, build output, dependencies, and oversized files. Every commit in the range is checked,
# not only the final tree: with merge commits, a file added and removed again inside the PR still
# lands in master's history.
# Extra local-only globs come from the LOCAL_ONLY_GLOBS repository variable (space-separated); it
# must be set, so a missing variable can't silently turn that part off.
# Usage: files-check.sh <base-sha> <head-sha>
set -euo pipefail
BASE="$1" HEAD="$2"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }
[ -n "${LOCAL_ONLY_GLOBS:-}" ] || { echo "::error::Repository variable LOCAL_ONLY_GLOBS is not set (Settings → Secrets and variables → Actions → Variables)."; exit 1; }
MAX_BYTES=$((1024 * 1024))   # 1 MB; client reference material, specs and generated API clients are exempt
errors=0
err() { echo "::error file=$1::$2 (commit ${3:0:7})"; errors=$((errors + 1)); }

check() { # $1 path, $2 commit
  local f="$1" sha="$2" base="${1##*/}" g size
  case "$f" in
    .tools/*)                                   err "$f" "Local tools folder" "$sha" ;;
    .*/progress/*|.*/reviews/*)                 err "$f" "Local-only notes folder" "$sha" ;;
    *.local.md|*.local.json|.envrc|*/.envrc)    err "$f" "Local-only file" "$sha" ;;
    node_modules/*|*/node_modules/*)            err "$f" "Dependencies" "$sha" ;;
    dist/*|*/dist/*|build/*|*/build/*)          err "$f" "Build output" "$sha" ;;
    coverage/*|*/coverage/*)                    err "$f" "Coverage output" "$sha" ;;
    logs/*|*/logs/*|*.log)                      err "$f" "Log file" "$sha" ;;
    uploads/*|*/uploads/*)                      err "$f" "Uploaded files" "$sha" ;;
    .keys/*|*/.keys/*|*.pem|*.key|*.pfx|*.p12|*.jks) err "$f" "Key or certificate" "$sha" ;;
    *.bak|*.bacpac|*.dacpac|*.trn|*.mdf|*.ldf|*.sqlite|*.sqlite3) err "$f" "Database file or backup" "$sha" ;;
    *.orig|*.rej|*.swp|*~|.DS_Store|*/.DS_Store|Thumbs.db) err "$f" "Editor/merge leftover" "$sha" ;;
  esac
  set -f   # globs are patterns, not files to expand
  for g in $LOCAL_ONLY_GLOBS; do
    # shellcheck disable=SC2053
    [[ "$f" == $g ]] && err "$f" "Local-only path ($g)" "$sha"
  done
  set +f
  case "$base" in
    *.example) ;;
    .env|.env.*) err "$f" "Environment file" "$sha" ;;
  esac
  case "$f" in
    docs/reference/*|apps/*/src/api/generated/*|openapi/*) ;;
    *) size="$(git cat-file -s "$sha:$f")"; [ "$size" -le "$MAX_BYTES" ] || err "$f" "File is $((size / 1024)) KB (limit 1024 KB)" "$sha" ;;
  esac
}

count=0
while IFS= read -r sha; do
  count=$((count + 1))
  # NUL-separated (names arrive unquoted); T (type change, e.g. symlink → file) counts as a change.
  while IFS= read -r -d '' f; do check "$f" "$sha"; done < <(git diff-tree --no-commit-id --name-only -r -z --diff-filter=ACMRT "$sha")
done < <(git rev-list --no-merges "$BASE..$HEAD")

[ "$errors" -eq 0 ] && echo "No forbidden or oversized files ($count commits checked)" || exit 1
