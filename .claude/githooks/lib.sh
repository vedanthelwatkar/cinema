#!/usr/bin/env bash
# Shared checks for the repo's git hooks. `npm install` enables them (the root prepare script runs
# scripts/enable-hooks.js); by hand: git config core.hooksPath .claude/githooks
# Every check fails closed: a missing names file, a bad pattern or a git grep error stops the commit.
set -uo pipefail
ALLOWED_DOMAIN="gmail.com"
TOOL_WORDS='claude|anthropic'
TOOL_TRAILERS='^(co-authored-by:|generated with)'
ROOT="$(git rev-parse --show-toplevel)"
LOCAL_NAMES_FILE="$ROOT/.claude/rules/other-work-isolation.local.md"

fail() { printf '\n\033[31m✖ %s\033[0m\n' "$*" >&2; exit 1; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }

# grep -E exits 2 on a bad pattern; 0 or 1 means the pattern compiled.
valid_ere() { printf '' | grep -E -e "$1" >/dev/null 2>&1; [ $? -le 1 ]; }

# Organisation names from the local-only rule file ("- Name" lines), escaped, as one regex.
# The file is required: without it the check would pass everything.
other_names_regex() {
  [ -f "$LOCAL_NAMES_FILE" ] || fail "Missing $LOCAL_NAMES_FILE. Recreate it on this clone (CLAUDE.md, 'After cloning')."
  local names
  names="$(tr -d '\r' <"$LOCAL_NAMES_FILE" | grep -E '^- ' | sed -E 's/^- +//; s/[[:space:]]+$//' | grep -v '^$' |
    sed -e 's/\\/\\\\/g' -e 's/[.*+?(){}|$[]/[&]/g' -e 's/\^/\\^/g' | paste -sd'|' -)"
  [ -n "$names" ] || fail "$LOCAL_NAMES_FILE lists no names (expected '- Name' lines)."
  valid_ere "$names" || fail "The names in $LOCAL_NAMES_FILE do not form a valid pattern."
  printf '%s\n' "$names"
}

# matches <regex> <text>: 0 match, 1 no match, fails on a grep error.
matches() {
  local rc=0
  grep -qiE -e "$1" <<<"$2" || rc=$?
  [ "$rc" -le 1 ] || fail "Pattern check failed (grep exit $rc)."
  return "$rc"
}

# git_grep_files <regex> <paths...>: files whose staged content matches; fails on a git grep error.
git_grep_files() {
  local re="$1" out rc
  shift
  # Literal pathspecs: a file named ':x' or with quotes in its name is matched as itself.
  out="$(GIT_LITERAL_PATHSPECS=1 git grep --cached -a -i -l -E -e "$re" -- "$@")"
  rc=$?
  [ "$rc" -le 1 ] || fail "git grep failed (exit $rc)."
  printf '%s' "$out"
}

check_email() { # $1 label, $2 email
  local e="${2,,}"
  case "$e" in
    *@"$ALLOWED_DOMAIN") ;;
    *) fail "$1 email is not @$ALLOWED_DOMAIN. Fix with: git config user.email <you>@$ALLOWED_DOMAIN (this repo only)." ;;
  esac
}

# $1 = message text, $2 = label, $3 = "strip-comments" only in commit-msg, where git itself
# removes '#' lines afterwards. A pushed commit's message is final, so nothing is stripped there.
check_message() {
  local msg="$1" lines names
  [ "${3:-}" = "strip-comments" ] && msg="$(printf '%s\n' "$msg" | grep -v '^#')"
  msg="$(printf '%s\n' "$msg" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')"
  lines="$(printf '%s\n' "$msg" | sed '/^[[:space:]]*$/d' | wc -l)"
  [ "$lines" -le 1 ] || fail "$2: commit message must be a single line (no body, no trailers)."
  matches "$TOOL_TRAILERS" "$msg" && fail "$2: no Co-Authored-By / 'Generated with' lines."
  matches "$TOOL_WORDS" "$msg" && fail "$2: commit message mentions the coding tooling."
  names="$(other_names_regex)" || exit 1
  matches "$names" "$msg" && fail "$2: commit message names another employer/client."
  return 0
}
