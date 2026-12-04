---
name: verify
description: Run lint, all workspace tests and frontend typechecks, and report one summary table.
---

Run each, continuing past failures, then report a table: check → pass/fail → one-line detail.

1. `npm run lint`
2. `npm test` (all workspaces; unit tests)
3. `npm run test:integration` only if `DB_HOST` is set in the environment (needs SQL Server)
4. `npm run typecheck -w apps/web` and `npm run typecheck -w apps/admin`
5. `npm run build -w apps/web` and `npm run build -w apps/admin`

Keep the report short: error counts and the first failing test name, not full logs.
