# CI pipeline

`.github/workflows/ci.yml` runs on every pull request into `master` (opened, updated, reopened)
and on every push to `master`. Merge only when the **ci-passed** check is green.

| Stage | Job | What it checks |
| --- | --- | --- |
| checks | allowed accounts & emails only | the GitHub account running the pipeline and the PR author are in the `ALLOWED_ACTORS` repository variable; every commit (PRs and pushes to `master`; the whole history on a manual run or a first push) has author and committer emails on the allowed domain (gmail.com), compared case-insensitively. A pushed range whose base is unknown (a force-push) fails |
| checks | commits, branch & words | every commit author/committer is on the allowed email domain; single-line messages, no trailers; PR title and description without trailers or forbidden words; no forbidden words or names in the files **each commit** changes, so a word added and removed again inside the PR still fails (regex from the `HYGIENE_PATTERN` / `HYGIENE_PATTERN_ALL_FILES` repository variables; paths in `TOOLING_PATHS` are exempt from the first). An invalid pattern or a `git grep` error fails the job |
| checks | no unnecessary files | in every commit of the PR: no local tooling (`.tools/`, local notes folders, and the `LOCAL_ONLY_GLOBS` repository variable, which must be set), logs, env files, keys and keystores, database files and backups, build/coverage output, dependencies; files over 1 MB (except client reference material, specs and the generated API clients) |
| checks | docs updated with the code | a PR that changes application code must change a file under `docs/`; a migration must change `docs/database.md`. The `no-docs-needed` label (say why in the PR) waives only the first rule |
| checks | rebased on master | the branch contains the current `master` and has no merge commits |
| checks | lint & format | `npm run lint` (eslint + prettier) |
| security | secret scan | gitleaks over the new commits (the PR's, the pushed range, or the whole history on a manual run) and over the current files, read-only; no allow-list, so fix the content instead |
| security | dependency audit | `npm audit --audit-level=high`, dev dependencies included (the build and codegen tools run in CI and on developer machines) |
| security | static analysis | semgrep JavaScript, Node.js and OWASP Top 10 rules, read-only mount; ERROR and WARNING findings fail. One rule is excluded, with the reason in decision D69 |
| security | tenancy rules | every `TenantId` table (CREATE TABLE, `queryInterface.createTable`, ALTER TABLE ADD) gets RLS in its migration (`addTenantRls` or `createTenantTable`); tenant never taken from the request (property, `?.`, destructuring, `req.get`/`req.header`); no SQL built with `${}` or `+`; RLS Bypass only in `packages/db`; `withSystemContext` only in `packages/db`, jobs and platform-admin code; `skipTenantCheck` only in platform-admin code with a reason. Heuristics, tested in `packages/db/tests/tenancyCheck.test.js` |
| test | unit + coverage | all Jest suites and the admin Vitest suite with per-workspace floors from `.github/coverage-thresholds.json`; the web app's tests once it has any |
| test | frontend | typecheck and production build for web and admin |
| test | API drift | regenerated OpenAPI specs and clients must equal what is committed |
| integration | SQL Server | fresh SQL Server 2022, logins script with the four logins (cbp_system included, so system transactions run as in production), migrations twice (second must be a no-op), seed twice, `db/` drift (new files count), integration suite (RLS, locking, idempotency) |
| gate | ci-passed | every job must succeed. Skipped counts as failed, except the PR-only checks (hygiene, files, rebase, docs) on a push to `master` (never on a manual run). A run on `master` is never cancelled by a newer push |

Reproduce locally with `make pipe` (every gate, summary at the end), or one at a time: `npm run lint`, `node .github/scripts/coverage.js`, `node .github/scripts/tenancy-check.js .`,
`bash .github/scripts/files-check.sh origin/master HEAD`, `bash .github/scripts/rebase-check.sh origin/master HEAD`,
`npm run test:integration` (needs `.env.integration`).

Merge method: **Create a merge commit** after rebasing (semi-linear history). Raise coverage floors as coverage
grows; lowering one needs an entry in `docs/decisions.md`.
