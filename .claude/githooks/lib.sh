#!/usr/bin/env bash
# Shared checks for the repo's git hooks (enable once per clone: git config core.hooksPath .claude/githooks)
set -u
ALLOWED_DOMAIN="gmail.com"
TOOL_WORDS='claude|anthropic'
TOOL_TRAILERS='^(co-authored-by:|generated with)'
ROOT="$(git rev-parse --show-toplevel)"
LOCAL_NAMES_FILE="$ROOT/.claude/rules/other-work-isolation.local.md"

fail() { printf '\n\033[31m✖ %s\033[0m\n' "$*" >&2; exit 1; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }

# Organisation names from the local-only rule file ("- Name" lines), as one regex.
other_names_regex() {
  [ -f "$LOCAL_NAMES_FILE" ] || { warn "No $LOCAL_NAMES_FILE: other-organisation name check skipped. Recreate it on this clone."; return; }
  grep -E '^- ' "$LOCAL_NAMES_FILE" | sed -E 's/^- +//; s/ +$//' | grep -v '^$' | paste -sd'|' -
}

check_email() { # $1 label, $2 email
  case "$2" in
    *@"$ALLOWED_DOMAIN") ;;
    *) fail "$1 email is not @$ALLOWED_DOMAIN. Fix with: git config user.email <you>@$ALLOWED_DOMAIN (this repo only)." ;;
  esac
}

check_message() { # $1 = message text, $2 = label
  local msg body lines names
  msg="$(printf '%s\n' "$1" | grep -v '^#' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')"
  lines="$(printf '%s\n' "$msg" | sed '/^[[:space:]]*$/d' | wc -l)"
  [ "$lines" -le 1 ] || fail "$2: commit message must be a single line (no body, no trailers)."
  printf '%s\n' "$msg" | grep -qiE "$TOOL_TRAILERS" && fail "$2: no Co-Authored-By / 'Generated with' lines."
  printf '%s\n' "$msg" | grep -qiE "$TOOL_WORDS" && fail "$2: commit message mentions the coding tooling."
  names="$(other_names_regex)"
  [ -n "$names" ] && printf '%s\n' "$msg" | grep -qiE "$names" && fail "$2: commit message names another employer/client."
  return 0
}
