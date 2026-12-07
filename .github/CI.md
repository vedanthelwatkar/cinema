# CI pipeline

`.github/workflows/ci.yml` runs on every pull request into `master` (opened, updated, reopened)
and on every push to `master`. Merge only when the **ci-passed** check is green.

| Stage | Job | What it checks |
| --- | --- | --- |
| checks | allowed accounts & emails only | the GitHub account running the pipeline and the PR author are in the `ALLOWED_ACTORS` repository variable; every commit (PRs and pushes to `master`) has author and committer emails on the allowed domain (gmail.com) |
| checks | commits, branch & words | every commit author/committer is on the allowed email domain; single-line messages, no trailers; no forbidden words or names (regex from the `HYGIENE_PATTERN` / `HYGIENE_PATTERN_ALL_FILES` repository variables; paths in `TOOLING_PATHS` are exempt from the first) |
| checks | no unnecessary files | no local tooling (`.tools/` and the `LOCAL_ONLY_GLOBS` repository variable), logs, env files, keys, build/coverage output, dependencies; files over 1 MB (except client reference material and generated API files) |
| checks | docs updated with the code | a PR that changes application code must change a file under `docs/`; a migration must change `docs/database.md`. Override with the `no-docs-needed` label and say why in the PR |
| checks | rebased on master | the branch contains the current `master` and has no merge commits |
| checks | lint & format | `npm run lint` (eslint + prettier) |
| security | secret scan | gitleaks over the new commits (the PR's, or the pushed range) and over the current files; no allow-list, so fix the content instead |
| security | dependency audit | `npm audit --omit=dev --audit-level=high` |
| security | static analysis | semgrep JavaScript, Node.js and OWASP Top 10 rules; ERROR findings fail |
| security | tenancy rules | every `TenantId` table gets RLS in its migration; tenant never taken from the request; no `${}`-built SQL; guard bypasses only in platform-admin code with a reason |
| test | unit + coverage | all backend Jest suites with per-workspace floors from `.github/coverage-thresholds.json`; admin Vitest suite |
| test | frontend | typecheck and production build for web and admin |
| test | API drift | regenerated OpenAPI specs and clients must equal what is committed |
| integration | SQL Server | fresh SQL Server 2022, logins script, migrations twice (second must be a no-op), integration suite (RLS, locking, idempotency) |
| gate | ci-passed | fails if any job failed or was cancelled |

Reproduce locally: `npm run lint`, `node .github/scripts/coverage.js`, `node .github/scripts/tenancy-check.js .`,
`bash .github/scripts/files-check.sh origin/master HEAD`, `bash .github/scripts/rebase-check.sh origin/master HEAD`,
`npm run test:integration` (needs `.env.integration`).

Merge method: **Create a merge commit** after rebasing (semi-linear history). Raise coverage floors as coverage
grows; lowering one needs an entry in `docs/decisions.md`.
