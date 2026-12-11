#!/usr/bin/env bash
# Docs must move with the code. Fails when a PR changes code that the design docs describe
# without touching the matching docs:
#   - a migration (packages/db/migrations)            → docs/database.md must change
#   - routes, services, packages or apps source code  → at least one file under docs/ must change
# Override for the second rule only: add the `no-docs-needed` label to the PR (say why in the PR
# description). A migration always needs docs/database.md.
# Usage: docs-check.sh <base> <head>     Labels come from PR_LABELS (JSON array of names).
set -euo pipefail
BASE="$1" HEAD="$2"
git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null || { echo "::error::Unknown base revision: $BASE"; exit 1; }
git rev-parse --quiet --verify "$HEAD^{commit}" >/dev/null || { echo "::error::Unknown head revision: $HEAD"; exit 1; }

# The label waives only the general code → docs rule; a migration always needs docs/database.md.
label=0
printf '%s' "${PR_LABELS:-[]}" | grep -q '"no-docs-needed"' && label=1

mapfile -t changed < <(git diff --name-only "$BASE...$HEAD")
migrations=0 code=0 docs=0 dbdoc=0
for f in "${changed[@]}"; do
  case "$f" in
    packages/db/migrations/*) migrations=1 ;;
    */generated/*|openapi/*|*/tests/*|*.test.*|*.spec.*) ;;
    services/*/src/*|packages/*/src/*|apps/*/src/*) code=1 ;;
  esac
  case "$f" in
    docs/database.md) dbdoc=1; docs=1 ;;
    docs/*) docs=1 ;;
  esac
done

errors=0
if [ "$migrations" = 1 ] && [ "$dbdoc" = 0 ]; then
  echo "::error::This PR adds or changes a migration but not docs/database.md. Update the entity list / rules there."
  errors=$((errors + 1))
fi
if [ "$code" = 1 ] && [ "$docs" = 0 ] && [ "$label" = 1 ]; then
  echo "Label no-docs-needed set: code changed without docs (the PR description must say why)."
elif [ "$code" = 1 ] && [ "$docs" = 0 ]; then
  echo "::error::This PR changes application code but no file under docs/. Update the doc for the area you changed (see the docs index in the README), or add the no-docs-needed label and say why."
  errors=$((errors + 1))
fi
[ "$errors" -eq 0 ] && echo "Docs check OK (code changed: $code, migrations changed: $migrations, docs changed: $docs)" || exit 1
