---
paths:
  - packages/db/**
  - services/**/src/services/**
  - services/reporting/**
---

# Database rules (full detail: docs/database.md)

- No SQL from string concatenation or template literals with variables.
  `sequelize.query` only with `replacements`/`bind`.
- Sort/filter keys go through an allow-list. Never pass request objects as `where`.
- No queries inside loops over rows (N+1). Batch with `IN (...)` + Map, or one `include`.
  Has-many includes on paginated lists use `separate: true`.
- Always `attributes: [...]`; never return secret columns.
- Lists are paginated (default 25, max 100) and have a query-count test.
- Money = BIGINT paise; rates = basis points; times = DATETIME2 UTC (`...AtUtc`).
- Enum change = CHECK constraint migration + `@cbp/common/constants` in the same commit.
- Index used for tenant lookups starts with `TenantId`; add indexes with the query that needs them.
