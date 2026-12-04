---
paths:
  - services/**/src/services/**
  - services/**/src/routes/**
  - packages/common/src/auth/**
  - packages/common/src/tenant/**
  - packages/db/src/**
---

# Tenancy & auth rules (full detail: docs/tenancy-and-security.md)

- Tenant comes only from the authenticated principal or the request host → TenantDomain.
  Never from body/query/custom header.
- Service functions take `ctx` first. Use `withTenant(ctx, where)` on every tenant query;
  `create` sets `TenantId: ctx.tenantId`.
- Tenant routes run inside `withTransaction(ctx, fn)` so RLS session context is set.
- Other tenant's resource → 404 (`NotFoundError`), never 403.
- Cinema-restricted staff: apply `cinemaScope(ctx)`.
- `{ skipTenantCheck: '<reason>' }` and the RLS `Bypass` flag are only for jobs and
  `/platform/*`; every use must be audited.
- Every route: authenticate → authorize(module, action) → validate → controller.
- Each new endpoint gets a cross-tenant test (tenant B → 404).
