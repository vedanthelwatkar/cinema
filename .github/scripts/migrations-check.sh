#!/usr/bin/env bash
# F12: a migration already on master is never changed, renamed or deleted. Databases that ran it
# keep the old version (SequelizeMeta records the file name only), so an edit would split the
# schema between machines. Fix forward with a new migration instead.
# The same for migrationHelpers.js (N11) and migrationRls.js: old migrations call them, so editing one
# changes what a new database gets. A change that leaves them alone (a new helper, a comment) needs the PR label
# "migration-helpers", which CI passes as MIGRATION_HELPERS_OK=true (set it yourself for npm run pipe).
# Usage: migrations-check.sh <base> <head>   (compares the merge base of the two with <head>)
set -euo pipefail
BASE="$1" HEAD="$2"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }

# --no-renames: a rename shows as delete + add, so it is caught as a delete.
# A plain assignment, so a git failure (no merge base in a shallow clone) stops the check instead of
# passing with an empty list.
touched="$(git diff --name-status --no-renames --diff-filter=DMT "$BASE...$HEAD" -- packages/db/migrations)" ||
  { echo "::error::Could not compare $BASE and $HEAD (is the history complete?)"; exit 1; }
if [ -n "$touched" ]; then
  printf '%s\n' "$touched"
  echo "::error::Migrations already on master were changed or deleted. Leave them as they are and add a new migration."
  exit 1
fi
helpers="$(git diff --name-only --no-renames "$BASE...$HEAD" -- \
  packages/db/src/migrationHelpers.js packages/db/src/migrationRls.js)" ||
  { echo "::error::Could not compare $BASE and $HEAD (is the history complete?)"; exit 1; }
if [ -n "$helpers" ] && [ "${MIGRATION_HELPERS_OK:-}" != "true" ]; then
  echo "::error::Shared migration code changed (${helpers//$'\n'/, }): migrations already on master use it. If they still build the same schema, add the label migration-helpers to the PR."
  exit 1
fi
echo "No migration on master was changed or deleted."
