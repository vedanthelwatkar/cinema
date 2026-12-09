---
paths:
  - packages/db/migrations/**
---

# Migration rules (full detail: docs/database.md → Migrations)

- File name `YYYYMMDDHHMM-kebab-description.js`. The stamp must sort after every migration already on
  origin/master (a static test checks it): never back-date or reuse an earlier stamp, even if
  the latest one on master is in the future.
- Never edit a migration that has been merged: add a follow-up migration instead.
- Guard every DDL with an existence check (sys.tables / sys.columns / sys.indexes /
  sys.check_constraints / sys.security_policies) so the migration is re-runnable.
- Name every PK/FK/UQ/IX/CK explicitly.
- New tenant table → add it to the RLS security policy in the same migration (filter + block predicates).
- `down()` throws (naming table + row count) instead of dropping data. Never run down() in production.
- Renames via `sp_rename` with schema-qualified names (`dbo.Table`).
- New NOT NULL column on a populated table: add NULL → backfill in batches → alter NOT NULL.
- Run the `migration-reviewer` agent before applying to a shared database.
