---
name: migration
description: Scaffold a new migration in packages/db/migrations following repo conventions (guarded DDL, named constraints, RLS policy for tenant tables, throwing down()). Argument is a kebab-case description.
disable-model-invocation: true
argument-hint: <kebab-case-description>
---

1. Read docs/database.md (Naming, Standard columns, Index rules, Migrations) and
   docs/tenancy-and-security.md (RLS).
2. Create `packages/db/migrations/<YYYYMMDDHHMM>-$ARGUMENTS.js` (timestamp = now, later than the newest file).
3. In `up`: guard each DDL with an existence check; name every constraint/index; for a new
   tenant table include TenantId + FK + standard columns + `IX_*` leading with TenantId, and add
   the table to `sec.TenantPolicy` (filter + block AFTER INSERT/UPDATE) via the shared helper.
4. In `down`: drop only if empty; otherwise throw with table name + row count.
5. Add/update the Sequelize model in `packages/db/src/models/` and any constants for CHECK enums.
6. Do not run the migration. Show the file and ask before running it, then run the
   `migration-reviewer` agent.
