#!/usr/bin/env bash
# Blocks files that must never reach master: local tooling, logs, env files, keys, build output,
# dependencies, and oversized files. Extra local-only globs come from the LOCAL_ONLY_GLOBS
# repository variable (space-separated). Usage: files-check.sh <base-sha> <head-sha>
set -euo pipefail
BASE="$1" HEAD="$2"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }
MAX_BYTES=$((1024 * 1024))   # 1 MB; client reference material and generated API files are exempt
errors=0
err() { echo "::error file=$1::$2"; errors=$((errors + 1)); }

while IFS= read -r f; do
  base="${f##*/}"
  case "$f" in
    .tools/*)                                   err "$f" "Local tools folder" ;;
    *.local.md|*.local.json)                    err "$f" "Local-only file" ;;
    node_modules/*|*/node_modules/*)            err "$f" "Dependencies" ;;
    dist/*|*/dist/*|build/*|*/build/*)          err "$f" "Build output" ;;
    coverage/*|*/coverage/*)                    err "$f" "Coverage output" ;;
    logs/*|*/logs/*|*.log)                      err "$f" "Log file" ;;
    uploads/*|*/uploads/*)                      err "$f" "Uploaded files" ;;
    .keys/*|*.pem|*.key|*.pfx|*.p12|*.jks)      err "$f" "Key or certificate" ;;
    *.orig|*.rej|*.swp|*~|.DS_Store|*/.DS_Store|Thumbs.db) err "$f" "Editor/merge leftover" ;;
  esac
  set -f   # globs are patterns, not files to expand
  for g in ${LOCAL_ONLY_GLOBS:-}; do
    # shellcheck disable=SC2053
    [[ "$f" == $g ]] && err "$f" "Local-only path ($g)"
  done
  set +f
  case "$base" in
    *.example) ;;
    .env|.env.*) err "$f" "Environment file" ;;
  esac
  case "$f" in
    docs/reference/*|*/generated/*|openapi/*) ;;
    *) size="$(git cat-file -s "$HEAD:$f")"; [ "$size" -le "$MAX_BYTES" ] || err "$f" "File is $((size / 1024)) KB (limit 1024 KB)" ;;
  esac
done < <(git diff --name-only --diff-filter=ACMR "$BASE...$HEAD")

[ "$errors" -eq 0 ] && echo "No forbidden or oversized files" || exit 1
