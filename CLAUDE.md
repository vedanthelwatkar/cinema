# CLAUDE.md — Cinema Booking Platform

Startup context for Claude Code. Read this first, then the doc for the area you
are touching (table at the bottom). Where a doc and the code disagree, fix
whichever is wrong in the same change — don't leave drift.

## Company laptop — hard rules (full list: .claude/rules/company-laptop.md)

- **STRICT:** never run anything that could trip IT/security monitoring or
  make the IT team call us. When in doubt, don't — ask first.
- **NEVER** run commands that probe the system, network or identity: no
  `nslookup`, `dig`, `ping`, `traceroute`, `ipconfig`/`ifconfig`, `ip`,
  `netstat`/`ss`, `hostname`, `whoami`, `systeminfo`, `uname`, env dumps,
  process listings, or anything reading Windows/host configuration. Ask first
  if a task seems to need one.
- **NEVER** use anything from the developer's other employers or clients (code, data,
  documents, credentials, accounts, infrastructure) or name them in this repo. Full rule:
  .claude/rules/other-work-isolation.md. QBusto (the developer's own project) is the only
  allowed outside reference.
- Commits: single-line messages only. No `Co-Authored-By` trailer or "Generated with"
  line. Commit messages, branch names and PR titles/descriptions never mention
  Claude / Claude Code / Anthropic. `CLAUDE.md` and `.claude/` (skills, agents, rules,
  settings.json) are tracked on purpose, so the tooling comes with every clone;
  `.claude/progress/`, `.claude/settings.local.json` and `.claude/rules/*.local.md` stay
  local (`.claude/.gitignore`, repeated in `.git/info/exclude`). Outside `CLAUDE.md` and `.claude/`, no
  committed file mentions Claude or Anthropic.
- After cloning: `npm install` enables the hooks (prepare script; by hand:
  `git config core.hooksPath .claude/githooks`). Recreate
  `.claude/rules/other-work-isolation.local.md` (local only): the hooks refuse to run without it.
  Never bypass the hooks with
  `--no-verify`; if a hook blocks you, fix the cause or ask.

## What this is

A **multi-tenant, BookMyShow-style cinema ticket booking platform** sold to
multiple cinema companies (tenants) from **one deployment and one database**.

- Customers book tickets in a white-labelled web app (per-tenant logo/colours).
- Cinema staff run everything from one admin dashboard: masters, cinemas,
  screens, seat layouts, movies, schedules, pricing, tax, vouchers, inventory.
- External channels (BookMyShow, District) and the client's own POS book
  through a partner API.
- The client builds the **POS** and the **reporting frontend**; we build their APIs.
- Hosted **on-premise** by the client, on **Windows Server** (D98): development and production are both
  Windows. No Docker, WSL or Linux-only commands in scripts or docs; `.sh` files run in Git Bash. They deploy; we hand over build/run docs.
- **No caching layer** (no Redis). Correctness and speed come from the database:
  good indexes, atomic SQL, no N+1.

Scope (what is and isn't included): [docs/scope.md](docs/scope.md), from the client's Scope of Work v2
(`docs/reference/scope/`, D73): Phase 1 = admin application + booking engine, partner API and API docs.
Tax and rebate come from the client's stored procedures (D75, D76). Plan with checklists, in topic
order: [docs/roadmap.md](docs/roadmap.md).

## Repository layout (npm workspaces monorepo)

```
packages/
  db/          Sequelize instance, ALL models, migrations, seeders (single source of schema)
  common/      env loader, logger, errors, auth middleware, tenant context,
               idempotency, rate limiting, validation, upload handling, money/time utils
  booking-core/ hold, confirm, cancel, pricing, vouchers, payment adapter (used by booking + partner)
  tax/         pure tax calculator, no DB; @cbp/tax/ticket: ticket tax from the client's procedure
services/
  booking/     :4001  customer + POS booking: availability, hold, confirm, payment, cancel/refund
  backoffice/  :4002  admin APIs: tenants, users, masters, cinemas, screens, layouts,
                      movies, schedules, pricing, tax, vouchers, email, uploads
  inventory/   :4003  F&B products, recipes, stores, suppliers, PO, GRN, transfers, stock
  reporting/   :4004  read-only report APIs (client builds the UI)
  partner/     :4005  sales-channel API for BookMyShow / District / client POS
apps/
  web/         :5173  customer booking app (React + Vite + TS, PWA)
  admin/       :5174  admin dashboard (React + Vite + TS + Ant Design)
docs/          design docs (see table below) + docs/reference (client mockups/specs)
```

All five services share **one SQL Server database** and import models from
`packages/db`. **Only `packages/db` owns migrations.** A service never defines
its own model or table.

## Stack

| Layer | Choice |
| --- | --- |
| Runtime | Node.js 22 LTS, JavaScript (CommonJS) in services/packages |
| HTTP | Express 5 |
| ORM | Sequelize 6 + `tedious` (Microsoft SQL Server 2019+) |
| Validation | Joi (request bodies, params, query, and env) |
| Auth | JWT RS256 (access 15 min + rotating refresh), bcrypt for passwords |
| Security | helmet, cors allow-list, express-rate-limit, hpp |
| Logging | winston (JSON), request id on every log line |
| Uploads | multer (memory) → magic-number check → sharp → local shared folder |
| Payment calls | undici (`fetch` with its own connections, D130) |
| Email | nodemailer (SMTP) via an outbox table |
| API docs | swagger-jsdoc → `openapi/<service>.json`; Orval generates frontend clients |
| Lint | ESLint (back end), Oxlint with the React hook rules (apps, D112), Prettier |
| Tests | Jest + supertest (services), Vitest (frontends) |
| Frontend | React 19, Vite, TypeScript, Ant Design (admin), react-hook-form + zod (web), zustand |

## Commands

```bash
npm install                      # all workspaces
npm run dev:setup                # new machine: .env files, token keys, upload folders (docs/local-setup.md)
npm run dev:company              # development only: a demo company and its two sign-ins
npm run dev:cashfree-check       # development only: our gateway code against the Cashfree sandbox (needs internet and test keys)
npm run db:migrate               # packages/db: sequelize-cli db:migrate
npm run db:seed                  # platform master data (countries, states, statuses...)
npm run db:test-tax-rates        # development only: made-up rates for the client's tax procedure
npm run db:export                # regenerate db/schema.dbml + db/backup/schema.sql (commit with the migration)
npm run dev:booking              # same for dev:backoffice | dev:inventory | dev:reporting | dev:partner
npm run dev:web | dev:admin
npm run dev                      # all five services together (scripts/dev.js), background jobs included; Ctrl-C stops them
npm run pipe                     # every CI gate locally + summary (skip some with the SKIP variable: secrets,sast,integration)
npm test                         # all workspaces
npm test -w services/booking     # one workspace
npm run lint                     # eslint (back end), oxlint (apps) + prettier check
npm run format                   # prettier --write on the whole repo
npm run test:integration         # integration tests (needs DB_* env; SQL Server)
npm run test:integration:tz      # the time-sensitive integration tests again under Asia/Kolkata
npm run typecheck | npm run build  # every workspace that has the script
npm run keys:generate            # dev RS256 key pairs into ./.keys (gitignored)
npm run platform:create-admin    # first platform_admin user
npm run platform:manage-admin    # a platform admin's new password, or deactivate the account
npm run gen:spec && npm run gen:api   # regenerate OpenAPI + frontend clients
```

Keep this list in sync with the root `package.json` when scripts change.

## NON-NEGOTIABLE RULES

These are what the client is paying for. A change that breaks one is a bug,
however small. Detail and the "why" live in the linked docs.

### 1. Tenant isolation — [docs/tenancy-and-security.md](docs/tenancy-and-security.md)
- Every tenant-owned table has `TenantId INT NOT NULL` (FK to `Tenant`) and every
  index used for lookups **starts with `TenantId`**. Exceptions: the identity tables that also
  hold platform rows (User, tokens, AuditLog, EmailOutbox) have a nullable `TenantId` (D15),
  and pre-tenant lookups (D13) use indexes on email/host/token hash.
- The tenant comes **only** from the authenticated principal (staff JWT, customer
  JWT, partner API key) or, for anonymous customer-app reads, from the
  **request host → TenantDomain** mapping. Never from a body, query or header
  the client controls.
- Every query on tenant data goes through `tenantScope(ctx)` /
  `withTenant(ctx, where)`. A raw query must include `TenantId = :tenantId`.
- SQL Server **Row-Level Security** is the second wall: each request's
  transaction sets `SESSION_CONTEXT('TenantId')`; RLS predicates filter and
  block on it and **return nothing when it is unset** (fail closed).
- Another tenant's resource is **404, never 403** — don't confirm it exists.
- Platform-admin (cross-tenant) actions live only under `/platform/*` routes in
  backoffice, require role `platform_admin`, and are audited.

### 2. No double booking — [docs/booking-engine.md](docs/booking-engine.md)
- Seat state lives in `ShowSeat` (one row per seat per show), created when a
  show is published. It is the **only** source of seat availability.
- A hold is **one conditional UPDATE** that claims all requested seats only if
  each is free (or its hold has expired); if `@@ROWCOUNT` ≠ seats requested, the
  transaction rolls back and the caller gets 409 `SEATS_UNAVAILABLE`.
- Confirmation flips `HELD → BOOKED` only where `HoldId` matches.
- **Final safety net:** filtered unique index on `BookingSeat (ShowId, SeatId)
  WHERE Status = 'CONFIRMED'`. Never drop or relax it.
- Never read-then-write seat status in application code. Never decide
  availability in JS.

### 3. Idempotency — [docs/api-conventions.md](docs/api-conventions.md)
- Every state-changing endpoint in booking, partner and payment flows requires
  an `Idempotency-Key` header; same key + same body hash replays the stored
  response; same key + different body is 409 `IDEMPOTENCY_KEY_REUSED`.
- Payment webhooks are idempotent on the gateway event id.
- State transitions are compare-and-set (`UPDATE … WHERE Status = @expected`),
  so a retry or a race produces one write.

### 4. Payments — [docs/payments.md](docs/payments.md)
- Money is **integer paise** (`BIGINT`) everywhere: DB, code, API. No floats.
- The server computes every amount. Clients send seat ids and voucher codes,
  never prices.
- Payment is confirmed only by server-side verification (gateway API or a
  signature-verified webhook), with an **exact** amount match. The browser's
  redirect is never proof of payment.
- Webhook route uses the **raw body** (mounted before `express.json()`).
- Gateway secrets are stored encrypted (AES-256-GCM), never logged.

### 5. Database access — [docs/database.md](docs/database.md)
- **No SQL built from strings.** `sequelize.query` only with `replacements`/`bind`.
  Sort/filter fields come from an allow-list, never straight from the request.
- **No N+1.** No query inside a loop over rows. Batch with `WHERE Id IN (...)`
  or a single `include`. Every list endpoint has a query-count test.
- Every list endpoint is **paginated** (default 25, max 100) and selects only
  the columns it returns (`attributes: [...]`).
- Schema changes only through migrations in `packages/db/migrations`. Migrations
  are re-runnable (existence-guarded) and `down()` refuses to drop data.
- Timestamps are `DATETIME2` in **UTC**. Cinema-local times are derived using the
  cinema's time zone; the business day starts at the cinema's configured hour
  (default 06:00).

### 6. API & code
- Every route: `authenticate` → `authorize(module, action)` → `validate(schema)`
  → controller → service. The controller is the route handler (a `controllers/` module or the
  inline handler in a route table, D64): it only calls one service and sends the result; rules
  live in services.
- Frontends hold **no business rules**. Every rule is enforced in a service.
- Errors use the shared `AppError` classes and the standard error body
  (`{ error: { code, message, details?, requestId } }`). No stack traces in responses.
- Read config only through `@cbp/common/env` (Joi-validated, fails at boot).
- Never commit secrets or `.env` files.

## Working style for Claude Code

- Before building a feature, read its doc in `docs/`. If the doc is silent or
  wrong, update the doc in the same PR.
- Check the client reference material in `docs/reference/` (mockups, specs, draft
  DB). It is **reference, not final**: use it for fields and flows, but follow this
  repo's conventions (naming, money in paise, UTC, TenantId) over the drafts.
- Small, reviewable commits. Each feature ships with route + validator + service +
  tests + OpenAPI annotation.
- After route changes: `npm run gen:spec && npm run gen:api`, once at the end.
- Before finishing booking/payment/tenancy work, run the relevant reviewer
  subagent in `.claude/agents/`: `booking-invariant-auditor`, `tenancy-auditor`,
  `migration-reviewer`, `adversarial-reviewer`.
- Skills: `/new-endpoint`, `/migration`, `/verify`, `/gen-api`. Path-scoped rules
  in `.claude/rules/` load automatically when you touch matching files.
- Log new decisions and any out-of-scope request in [docs/decisions.md](docs/decisions.md).
- Patterns may be borrowed from the developer's earlier project QBusto (tenant
  scoping, idempotency keys, upload validation, payment transitions), but this is
  a separate codebase with its own schema and rules. Adapt; don't copy
  QBusto-specific behaviour.

## Docs index

| Doc | Read before touching |
| --- | --- |
| [docs/scope.md](docs/scope.md) | anything — what we're building and what's out |
| [docs/local-setup.md](docs/local-setup.md) | starting it locally; checklist of what is built |
| [docs/architecture.md](docs/architecture.md) | service boundaries, shared packages, env vars, jobs |
| [docs/database.md](docs/database.md) | models, migrations, naming, indexes, entity list |
| [docs/tenancy-and-security.md](docs/tenancy-and-security.md) | auth, roles, RLS, rate limits, uploads |
| [docs/booking-engine.md](docs/booking-engine.md) | ShowSeat, holds, confirm, cancel, jobs |
| [docs/payments.md](docs/payments.md) | gateway adapter, webhooks, refunds, reconciliation |
| [docs/backoffice.md](docs/backoffice.md) | masters, cinemas, screens, layouts, movies, schedules, vouchers, email |
| [docs/tax-engine.md](docs/tax-engine.md) | tax policies, GST slabs, LBET, show tax, price breakup |
| [docs/inventory.md](docs/inventory.md) | F&B products, recipes, stock ledger, PO/GRN |
| [docs/partner-api.md](docs/partner-api.md) | BookMyShow / District / POS channel API |
| [docs/reporting.md](docs/reporting.md) | report endpoints, read-only DB user |
| [docs/frontend.md](docs/frontend.md) | web app and admin dashboard |
| [docs/api-conventions.md](docs/api-conventions.md) | URLs, errors, pagination, idempotency, OpenAPI |
| [docs/decisions.md](docs/decisions.md) | design decisions + open questions for the client |
| [docs/roadmap.md](docs/roadmap.md) | weekly plan and task checklists |
