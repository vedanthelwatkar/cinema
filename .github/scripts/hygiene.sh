#!/usr/bin/env bash
# Pull-request hygiene: commit identity, commit messages, branch name and forbidden words.
# Usage: hygiene.sh <base-sha> <head-sha> <branch-name>
# The forbidden-words regex comes from the HYGIENE_PATTERN repository variable so the words
# themselves never appear in the repo. It is never printed.
set -euo pipefail
BASE="$1" HEAD="$2" BRANCH="$3"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }
DOMAIN="${ALLOWED_EMAIL_DOMAIN:-gmail.com}"
errors=0
err() { echo "::error::$*"; errors=$((errors + 1)); }

[ -n "${HYGIENE_PATTERN:-}" ] || { echo "::error::Repository variable HYGIENE_PATTERN is not set (Settings → Secrets and variables → Actions → Variables)."; exit 1; }

for sha in $(git rev-list "$BASE..$HEAD"); do
  short="${sha:0:7}"
  ae="$(git log -1 --format=%ae "$sha")"; ce="$(git log -1 --format=%ce "$sha")"
  [[ "$ae" == *"@$DOMAIN" ]] || err "Commit $short: author email is not @$DOMAIN"
  [[ "$ce" == *"@$DOMAIN" || "$ce" == "noreply@github.com" ]] || err "Commit $short: committer email is not @$DOMAIN"
  msg="$(git log -1 --format=%B "$sha" | sed '/^[[:space:]]*$/d')"
  [ "$(printf '%s\n' "$msg" | wc -l)" -le 1 ] || err "Commit $short: message must be a single line"
  printf '%s\n' "$msg" | grep -qiE '^(co-authored-by:|generated with)' && err "Commit $short: attribution/trailer line"
  printf '%s\n' "$msg" | grep -qiE "$HYGIENE_PATTERN" && err "Commit $short: message contains a forbidden word"
done

printf '%s\n' "$BRANCH" | grep -qiE "$HYGIENE_PATTERN" && err "Branch name contains a forbidden word"

# Changed files must not contain forbidden words (binaries included), except the tooling paths listed
# (space-separated) in the TOOLING_PATHS repository variable, which may name the tool itself.
excludes=(); set -f; for t in ${TOOLING_PATHS:-}; do excludes+=(":(exclude)$t" ":(exclude)$t/**"); done; set +f
mapfile -t files < <(git diff --name-only --diff-filter=ACMR "$BASE...$HEAD" -- . "${excludes[@]}")
if [ "${#files[@]}" -gt 0 ]; then
  while IFS= read -r f; do err "Forbidden word in ${f#"$HEAD":}"; done < <(git grep -a -i -l -E "$HYGIENE_PATTERN" "$HEAD" -- "${files[@]}")
fi
# Tooling folder may mention the tool, but never other organisations: second pattern, optional.
if [ -n "${HYGIENE_PATTERN_ALL_FILES:-}" ]; then
  mapfile -t all < <(git diff --name-only --diff-filter=ACMR "$BASE...$HEAD")
  if [ "${#all[@]}" -gt 0 ]; then
    while IFS= read -r f; do err "Forbidden name in ${f#"$HEAD":}"; done < <(git grep -a -i -l -E "$HYGIENE_PATTERN_ALL_FILES" "$HEAD" -- "${all[@]}")
  fi
fi

[ "$errors" -eq 0 ] && echo "Hygiene OK ($(git rev-list --count "$BASE..$HEAD") commits checked)" || exit 1
