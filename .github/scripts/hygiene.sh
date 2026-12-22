#!/usr/bin/env bash
# Pull-request hygiene: commit identity, commit messages, branch name, PR title and description,
# and forbidden words in every commit's changed files (not only the final tree: with merge commits,
# a word added and removed again inside the PR still lands in master's history).
# Usage: hygiene.sh <base-sha> <head-sha> <branch-name>
# PR_TITLE / PR_BODY (optional, from the event) are checked like commit messages, minus the
# single-line rule. The forbidden-words regex comes from the HYGIENE_PATTERN repository variable
# so the words themselves never appear in the repo. It is never printed.
# Fails closed: an invalid pattern or a git grep error is an error, never "no match".
set -euo pipefail
BASE="$1" HEAD="$2" BRANCH="$3"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }
DOMAIN="${ALLOWED_EMAIL_DOMAIN:-gmail.com}"
DOMAIN="${DOMAIN,,}"
TRAILERS='^(co-authored-by:|generated with)'
errors=0
err() { echo "::error::$*"; errors=$((errors + 1)); }

[ -n "${HYGIENE_PATTERN:-}" ] || { echo "::error::Repository variable HYGIENE_PATTERN is not set (Settings → Secrets and variables → Actions → Variables)."; exit 1; }
valid_ere() { local rc=0; printf '' | grep -E -e "$1" >/dev/null 2>&1 || rc=$?; [ "$rc" -le 1 ]; }
valid_ere "$HYGIENE_PATTERN" || { echo "::error::HYGIENE_PATTERN is not a valid extended regex."; exit 1; }
[ -n "${HYGIENE_PATTERN_ALL_FILES:-}" ] || { echo "::error::Repository variable HYGIENE_PATTERN_ALL_FILES is not set."; exit 1; }
valid_ere "$HYGIENE_PATTERN_ALL_FILES" || { echo "::error::HYGIENE_PATTERN_ALL_FILES is not a valid extended regex."; exit 1; }

# has <regex> <text>: true on a match (patterns were validated above, so 1 means no match).
# A here-string, not a pipe: with pipefail, grep -q stopping early would make printf's SIGPIPE
# look like "no match" on a long PR description.
has() { grep -qiE -e "$1" <<<"$2"; }

# grep_tree <regex> <commit> <paths...>: files in that commit matching; exits on a git grep error.
grep_tree() {
  local re="$1" sha="$2" rc=0
  shift 2
  GIT_LITERAL_PATHSPECS=1 git grep -a -i -l -E -e "$re" "$sha" -- "$@" || rc=$?
  [ "$rc" -le 1 ] || { echo "::error::git grep failed (exit $rc) on ${sha:0:7}"; exit 1; }
}

# Tooling paths (TOOLING_PATHS, space-separated) are filtered here rather than with pathspec magic,
# so every other path can be passed literally.
tooling() { local t; set -f; for t in ${TOOLING_PATHS:-}; do [[ "$1" == "$t" || "$1" == "$t"/* ]] && { set +f; return 0; }; done; set +f; return 1; }

count=0
while IFS= read -r sha; do
  count=$((count + 1))
  short="${sha:0:7}"
  ae="$(git log -1 --format=%ae "$sha")"; ce="$(git log -1 --format=%ce "$sha")"
  [[ "${ae,,}" == *"@$DOMAIN" ]] || err "Commit $short: author email is not @$DOMAIN"
  [[ "${ce,,}" == *"@$DOMAIN" || "$ce" == "noreply@github.com" ]] || err "Commit $short: committer email is not @$DOMAIN"
  msg="$(git log -1 --format=%B "$sha" | sed '/^[[:space:]]*$/d')"
  [ "$(printf '%s\n' "$msg" | wc -l)" -le 1 ] || err "Commit $short: message must be a single line"
  has "$TRAILERS" "$msg" && err "Commit $short: attribution/trailer line"
  has "$HYGIENE_PATTERN" "$msg" && err "Commit $short: message contains a forbidden word"

  # Files this commit adds or changes. Tooling paths (TOOLING_PATHS, space-separated) may name the
  # tool itself, but never other organisations: the second pattern covers every file.
  # NUL-separated (names arrive unquoted); T (type change) counts as a change.
  mapfile -d '' -t all < <(git diff-tree --no-commit-id --name-only -r -z --diff-filter=ACMRT "$sha")
  files=(); for f in "${all[@]}"; do tooling "$f" || files+=("$f"); done
  if [ "${#files[@]}" -gt 0 ]; then
    hits="$(grep_tree "$HYGIENE_PATTERN" "$sha" "${files[@]}")"
    while IFS= read -r f; do [ -n "$f" ] && err "Commit $short: forbidden word in ${f#"$sha":}"; done <<<"$hits"
  fi
  if [ "${#all[@]}" -gt 0 ]; then
    hits="$(grep_tree "$HYGIENE_PATTERN_ALL_FILES" "$sha" "${all[@]}")"
    while IFS= read -r f; do [ -n "$f" ] && err "Commit $short: forbidden name in ${f#"$sha":}"; done <<<"$hits"
  fi
done < <(git rev-list --no-merges "$BASE..$HEAD")

has "$HYGIENE_PATTERN" "$BRANCH" && err "Branch name contains a forbidden word"
for part in PR_TITLE PR_BODY; do
  text="${!part:-}"
  [ -n "$text" ] || continue
  has "$TRAILERS" "$text" && err "Pull request ${part#PR_}: attribution/trailer line"
  has "$HYGIENE_PATTERN" "$text" && err "Pull request ${part#PR_}: contains a forbidden word"
done

[ "$errors" -eq 0 ] && echo "Hygiene OK ($count commits checked)" || exit 1
