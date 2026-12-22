#!/usr/bin/env bash
# Runs the CI gates (.github/workflows/ci.yml) locally before you push: `make pipe`.
# Every gate runs even if an earlier one fails; a summary follows, and the exit code is
# non-zero if any gate failed. Skip gates by name: SKIP=secrets,sast,integration make pipe
#
# Differences from CI:
# - The base is origin/master (fetched first) and the head is your current HEAD.
# - access checks the commit emails only (the GitHub actor and PR author exist only in CI).
# - secrets and sast need Docker. They scan the commits and the committed files only (a clean
#   export of HEAD), never local files such as .env.integration.
# - .env.integration is read as plain KEY=VALUE lines, never run as shell code (A96).
# - integration creates a fresh throwaway database (<DB_NAME>_pipe) when .env.integration has
#   DB_ADMIN_USER / DB_ADMIN_PASSWORD, then migrates it twice, checks db/ and runs the integration
#   tests on it, as CI does. Without them it uses DB_NAME as it is, which can hide drift.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1

hooks="$(git config core.hooksPath || true)"
if [ -n "$hooks" ] && [ -f "$hooks/ci-env.sh" ]; then
  # shellcheck disable=SC1090
  . "$hooks/ci-env.sh"
  set +e
else
  echo "Git hooks are not enabled (run npm install: its prepare script enables them); hygiene and files checks will fail."
fi

timeout 60 git fetch -q --no-tags origin master || { echo "Could not fetch origin/master"; exit 1; }
BASE=origin/master
BRANCH="$(git branch --show-current)"
GENERATED=(openapi apps/admin/src/api/generated apps/web/src/api/generated)
EXPORT=""
cleanup() { [ -n "$EXPORT" ] && rm -rf "$EXPORT"; }
trap cleanup EXIT

export_head() { # clean copy of the committed files, for the scanners
  [ -n "$EXPORT" ] && return 0
  EXPORT="$(mktemp -d)" && git archive HEAD | tar -x -C "$EXPORT"
}
# KEY=VALUE lines into the environment without shell evaluation: values keep $, #, `, ; and
# spaces as written. Blank lines and lines starting with # are skipped; one pair of surrounding
# quotes is removed.
load_env_file() {
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    [[ "$line" == *=* && "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "$1: skipped a line that is not KEY=VALUE"; continue; }
    if [[ "$val" =~ ^\"(.*)\"$ || "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
    export "$key=$val"
  done <"$1"
}
need_docker() { command -v docker >/dev/null || { echo "Docker is not available (or SKIP=$1)."; return 1; }; }

access() { ALLOWED_ACTORS=local ACTOR=local bash .github/scripts/access-check.sh "$(git merge-base "$BASE" HEAD)" HEAD; }
hygiene() { bash .github/scripts/hygiene.sh "$(git merge-base "$BASE" HEAD)" HEAD "$BRANCH"; }
files() { bash .github/scripts/files-check.sh "$BASE" HEAD; }
rebase() { bash .github/scripts/rebase-check.sh "$BASE" HEAD; }
docs() { PR_LABELS='[]' bash .github/scripts/docs-check.sh "$BASE" HEAD && bash .github/scripts/migrations-check.sh "$BASE" HEAD; }
lint() { npm run --silent lint; }
secrets() {
  need_docker secrets && export_head || return 1
  local img=ghcr.io/gitleaks/gitleaks:v8.30.1
  echo "Commits $BASE..HEAD"
  # Same mode as CI (git history, read-only mount): gitleaks reads the commits, not the work tree.
  docker run --rm -v "$PWD:/repo:ro" -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
    "$img" git /repo --log-opts="$BASE..HEAD" --redact --verbose --no-banner --exit-code 1 || return 1
  echo "Committed files"
  docker run --rm -v "$EXPORT:/repo:ro" "$img" dir /repo --redact --verbose --no-banner --exit-code 1
}
deps() { npm audit --audit-level=high; }
sast() {
  need_docker sast && export_head || return 1
  docker run --rm -v "$EXPORT:/src:ro" -w /src semgrep/semgrep:1.188.0 \
    semgrep scan --config p/javascript --config p/nodejsscan --config p/owasp-top-ten \
    --severity ERROR --severity WARNING --error --metrics off \
    --exclude-rule ajinabraham.njsscan.dos.regex_dos.regex_dos \
    --exclude 'tests' --exclude '*.test.*' --exclude 'docs' --exclude 'openapi' --exclude '**/generated/**'
}
tenancy() { node .github/scripts/tenancy-check.js .; }
unit() { node .github/scripts/coverage.js && npm test -w apps/web --if-present; }
frontend() { npm run typecheck && npm run build -w apps/web -w apps/admin; }
api_drift() {
  npm run gen:spec && npm run gen:api || return 1
  local changed
  changed="$(git status --porcelain -- "${GENERATED[@]}")"
  [ -z "$changed" ] && return 0
  printf '%s\n' "$changed"
  echo "Generated specs/clients differ from the last commit. Commit them (they were just regenerated)."
  return 1
}
integration() {
  [ -f .env.integration ] || { echo "No .env.integration (see .env.integration.example), or SKIP=integration."; return 1; }
  (
    load_env_file .env.integration
    # Refuse a database not named as a test one before migrating or seeding it (A104).
    node -e "const p = require('./scripts/db/guards').integrationDbProblem(process.env); if (p) { console.error(p); process.exit(1); }" || exit 1
    if [ -n "${DB_ADMIN_USER:-}" ] && [ -n "${DB_ADMIN_PASSWORD:-}" ]; then
      # Fresh throwaway database, as in CI: leftovers in a long-lived test database (e.g. from
      # migration re-runs in the tests) would otherwise end up in the schema export unnoticed.
      export DB_NAME="${DB_NAME}_pipe"
      node scripts/db/scratch-db.js drop "$DB_NAME" && node scripts/db/scratch-db.js create "$DB_NAME" || exit 1
      trap 'node scripts/db/scratch-db.js drop "$DB_NAME"' EXIT
      echo "Using a fresh database, $DB_NAME (dropped afterwards)."
    else
      echo "DB_ADMIN_USER / DB_ADMIN_PASSWORD not set in .env.integration: using $DB_NAME as it is."
      echo "Leftovers in that database can hide schema drift that CI will catch."
    fi
    npm run db:migrate || exit 1
    second="$(npm run db:migrate 2>&1)" || { printf '%s\n' "$second"; echo "Second migration run failed"; exit 1; }
    printf '%s\n' "$second"
    grep -q ': migrating' <<<"$second" && { echo "Second migration run was not a no-op"; exit 1; }
    npm run db:seed && npm run db:seed || { echo "Seeding failed or is not re-runnable"; exit 1; }
    npm run db:export || exit 1
    local changed
    changed="$(git status --porcelain -- db/)"
    [ -z "$changed" ] || { printf '%s\n' "$changed"; echo "db/ is out of date with the migrations: commit the regenerated files."; exit 1; }
    if [ -n "${DB_ADMIN_USER:-}" ]; then node scripts/db/scratch-db.js check-restore "${DB_NAME%_pipe}_restore_pipe" || exit 1; fi
    npm run test:integration || exit 1
    npm run test:integration:tz
  )
}

NAMES=() RESULTS=()
gate() { # gate <name> <function>
  NAMES+=("$1")
  if [[ ",${SKIP:-}," == *",$1,"* ]]; then RESULTS+=(SKIP); return; fi
  printf '\n\033[1m▶ %s\033[0m\n' "$1"
  if "$2"; then RESULTS+=(PASS); else RESULTS+=(FAIL); fi
}

gate access access
gate hygiene hygiene
gate files files
gate rebase rebase
gate docs docs
gate lint lint
gate secrets secrets
gate deps deps
gate sast sast
gate tenancy tenancy
gate unit unit
gate frontend frontend
gate api-drift api_drift
gate integration integration

failed=0
printf '\n%-12s %s\n' GATE RESULT
for i in "${!NAMES[@]}"; do
  case "${RESULTS[$i]}" in
    PASS) c=32 ;; FAIL) c=31; failed=1 ;; *) c=33 ;;
  esac
  printf '%-12s \033[%sm%s\033[0m\n' "${NAMES[$i]}" "$c" "${RESULTS[$i]}"
done
exit "$failed"
