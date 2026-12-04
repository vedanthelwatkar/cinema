# Decisions & open questions

Record a decision here when you make one that isn't obvious from the code.
Keep entries short: date, decision, why.

## Decisions

| # | Date | Decision | Why |
| --- | --- | --- | --- |
| D1 | 2026-12-04 | npm-workspaces monorepo: 5 services + `db`, `common`, `booking-core`, `tax` packages + 2 apps | one schema, shared models, partner and booking share logic |
| D2 | 2026-12-04 | JavaScript (CommonJS) for backend, TypeScript for frontends | matches the developer's existing stack; fastest to build |
| D3 | 2026-12-04 | Shared DB, `TenantId` on every non-global table + SQL Server RLS | client requirement: strict isolation in one database |
| D4 | 2026-12-04 | `ShowSeat` row per seat per show + conditional UPDATE for holds | no cache allowed; DB-level atomicity is the strongest guarantee |
| D5 | 2026-12-04 | Money as integer paise (`BIGINT`), rates in basis points | no float rounding errors |
| D6 | 2026-12-04 | Store UTC (`DATETIME2`), derive cinema-local times and business date | multi-tenant, possibly multi-timezone |
| D7 | 2026-12-04 | JWT RS256; only backoffice/booking hold the private key | other services can verify but never mint tokens |
| D8 | 2026-12-04 | In-memory rate limiting per process; account lockout in DB | no Redis; lockout must survive restarts and scale-out |
| D9 | 2026-12-04 | Background jobs in per-service worker processes, guarded by `sp_getapplock` | safe if the client runs more than one instance |
| D10 | 2026-12-04 | Tax policies immutable once published; status derived from dates | spec requires versioning and automatic switch-over |
| D11 | 2026-12-04 | Images re-encoded to WebP variants with sharp; no SVG | security (strip payloads) + fast loading without a CDN |
| D12 | 2026-12-04 | Whole-booking cancellation only | keeps refunds/tax simple; partial cancel out of scope |
| D13 | 2026-12-04 | Staff email unique platform-wide (`UQ_User_Email`). Pre-tenant lookups (staff login by email, refresh token by hash, host → TenantDomain) live in ONE module of named functions run through `withSystemContext(reason, fn)` (sets the RLS `Bypass` key); each selects only the columns it needs and logs its reason | these lookups happen before the tenant is known; keeping them in one grep-able module makes every bypass auditable |
| D14 | 2026-12-04 | `IdempotencyKey` unique key = (TenantId, PrincipalKey, Scope, Key); PrincipalKey is `staff:12` / `customer:9` / `partner:3` | without PrincipalKey, one user replaying another user's key would receive that user's stored response |
| D15 | 2026-12-04 | `RefreshToken` carries TenantId (NULL for platform admins). Rows in `User`, `RefreshToken`, `AuditLog` (and `PasswordResetToken`, `EmailOutbox`) with NULL TenantId are visible only under Bypass | the RLS predicate never matches NULL, so platform rows fail closed for tenant sessions |
| D16 | 2026-12-04 | Only `packages/db` may call `sp_set_session_context` (one file); a unit test enforces it | a stray call elsewhere could set or leak a tenant context |
| D17 | 2026-12-04 | `UserCinema` is created with the Cinema migration in Week 2 | `Cinema` doesn't exist yet; FK needs it |
| D18 | 2026-12-04 | Password-reset emails are queued in `EmailOutbox` from Week 1; the sending worker lands in Week 5. Until then, in development only, the reset link is logged at debug level | keeps the reset flow complete and testable without SMTP |

## Open questions for the client

| # | Question | Blocks |
| --- | --- | --- |
| Q1 | Load target: concurrent users and bookings/minute; server specs (CPU/RAM/SQL edition) | load test (week 8) |
| Q2 | Which payment gateway? Sandbox credentials | booking (week 4) |
| Q3 | GST rate for ₹105.01–₹117.99 | publishing any tax policy |
| Q4 | 3–4 worked ticket tax examples (MH, KL, TN × film types) with exact rupee breakup; does GST apply inside service charge/TMC? | tax golden tests (week 3) |
| Q5 | Tax applied by show date or sale date? | tax engine |
| Q6 | Maharashtra: service charge by movie language (Marathi vs others) — real rule? | tax config |
| Q7 | "Tax-free" movie: which components are waived? | tax engine |
| Q8 | Show tax after post-closure cancellations: recalc or not? | close-show job |
| Q9 | Cancellation/refund policy defaults; convenience fee on online bookings? | booking |
| Q10 | BookMyShow / District: do they call our API or do we call theirs? Their docs + sandbox | partner (week 7) |
| Q11 | Report list final + distributor share formula | reporting (week 7) |
| Q12 | Does the POS send F&B prices or should we price from the menu? | inventory POS API |
| Q13 | Allow negative stock per store? | inventory |
| Q14 | Seat hold time (default 8 min) and max seats per booking (default 10) | booking |
| Q15 | Customer accounts: shared across a tenant's brands, or per brand? | customer auth |
| Q16 | Staff email unique across the whole platform (someone working for two cinema companies needs two logins)? One admin URL for all tenants? | staff auth (D13) |
| Q17 | Each tenant's customer-app domain or subdomain list | tenant resolution by host (week 5) |
| Q18 | Server OS (Windows or Linux), IIS or nginx, SQL Server version and edition | deploy docs, load test |
| Q19 | Confirm the project start date, and who on the client side is reachable 21 Dec–3 Jan | schedule |

## Out-of-scope requests (log here, don't build)

| Date | Request | Status |
| --- | --- | --- |
| | | |
