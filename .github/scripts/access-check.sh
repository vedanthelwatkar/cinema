#!/usr/bin/env bash
# Only allowed people may act on this repo. Fails when:
#  - the GitHub account that triggered the run, or the PR author, is not in ALLOWED_ACTORS
#    (repository variable, space-separated GitHub logins);
#  - any commit in the range has an author email outside ALLOWED_EMAIL_DOMAIN (default gmail.com),
#    or a committer email outside it (GitHub's own web-merge committer is accepted).
# Usage: access-check.sh <base-or-empty> <head>
set -euo pipefail
BASE="${1:-}" HEAD="$2"
DOMAIN="${ALLOWED_EMAIL_DOMAIN:-gmail.com}"
errors=0
err() { echo "::error::$*"; errors=$((errors + 1)); }

[ -n "${ALLOWED_ACTORS:-}" ] || { echo "::error::Repository variable ALLOWED_ACTORS is not set."; exit 1; }
in_list() { local x; for x in $ALLOWED_ACTORS; do [ "${x,,}" = "${1,,}" ] && return 0; done; return 1; }
in_list "${ACTOR:?}" || err "Run triggered by '$ACTOR', who is not an allowed account"
[ -z "${PR_AUTHOR:-}" ] || in_list "$PR_AUTHOR" || err "Pull request opened by '$PR_AUTHOR', who is not an allowed account"

git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }
# No base (manual run) or an all-zero one (first push): the whole history. A base that is given
# but unknown means history was rewritten (force-push): fail rather than check only the tip (A106).
if [ -z "$BASE" ] || [[ "$BASE" =~ ^0+$ ]]; then
  range=("$HEAD")
elif git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null; then
  range=("$BASE..$HEAD")
else
  echo "::error::Base revision $BASE is not in this history (force-push?). Force-pushes to master are not allowed."
  exit 1
fi
count=0
DOMAIN="${DOMAIN,,}"
while IFS= read -r sha; do
  count=$((count + 1))
  ae="$(git log -1 --format=%ae "$sha")"; ce="$(git log -1 --format=%ce "$sha")"
  [[ "${ae,,}" == *"@$DOMAIN" ]] || err "Commit ${sha:0:7}: author email is not @$DOMAIN"
  [[ "${ce,,}" == *"@$DOMAIN" || "$ce" == "noreply@github.com" ]] || err "Commit ${sha:0:7}: committer email is not @$DOMAIN"
done < <(git rev-list "${range[@]}")
[ "$errors" -eq 0 ] && echo "Access OK: actor allowed, $count commit(s) from @$DOMAIN" || exit 1
