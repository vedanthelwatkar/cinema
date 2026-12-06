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
| D13 | 2026-12-04 | Staff email unique platform-wide (`UQ_User_Email`). Pre-tenant lookups (staff login by email, refresh token by hash, host → TenantDomain) live in ONE module of named functions run through `withSystemContext(reason, fn)` (sets the RLS `Bypass` key); each selects only the columns it needs and logs its reason. **Amended (Week 2, F3):** only the *lookups* (and platform-admin rows, `TenantId NULL`) run under Bypass. The writes that follow a lookup for a tenant user run in `withTransaction({ tenantId })` with the tenant taken from the looked-up row, so RLS filter and block predicates apply. These writes are: login completion, failed-login counting, token rotation, family revoke and logout, reset-token creation and consumption, and the auth audit row. Every write that still runs under Bypass also filters `TenantId` NULL-safely (`TenantId = :tenantId OR (TenantId IS NULL AND :tenantId IS NULL)`), and so do the tenant-transaction writes | these lookups happen before the tenant is known; keeping them in one grep-able module makes every bypass auditable; writes under the tenant's own context keep RLS as a second wall even when a lookup is wrong |
| D14 | 2026-12-04 | `IdempotencyKey` unique key = (TenantId, PrincipalKey, Scope, Key); PrincipalKey is `staff:12` / `customer:9` / `partner:3` | without PrincipalKey, one user replaying another user's key would receive that user's stored response |
| D15 | 2026-12-04 | `RefreshToken` carries TenantId (NULL for platform admins). Rows in `User`, `RefreshToken`, `AuditLog` (and `PasswordResetToken`, `EmailOutbox`) with NULL TenantId are visible only under Bypass | the RLS predicate never matches NULL, so platform rows fail closed for tenant sessions |
| D16 | 2026-12-04 | Only `packages/db` may call `sp_set_session_context` (one file); a unit test enforces it | a stray call elsewhere could set or leak a tenant context |
| D17 | 2026-12-04 | `UserCinema` is created with the Cinema migration in Week 2 | `Cinema` doesn't exist yet; FK needs it |
| D18 | 2026-12-04 | Password-reset emails are queued in `EmailOutbox` from Week 1; the sending worker lands in Week 5. Until then, in development only, the reset link is logged at debug level | keeps the reset flow complete and testable without SMTP |
| D19 | 2026-12-04 | Global masters keep only global facts from the Country/State/City mockups (names, ISO/GST codes, phone code, pincode, default time zone/currency/language, flags, effective dates, remarks). Tenant-owned defaults on those mockups (area, territory, cinema type/tier, tax region/structure, payment mode/gateway) and the SEO fields (meta title/keywords/description, rich description) are left out | a global row can't point at tenant-owned data; SEO fields have no consumer in scope |
| D20 | 2026-12-04 | Platform admins are `User` rows with `TenantId NULL` and `IsPlatformAdmin = 1` (CHECK ties the two); `platform_admin` is a principal flag, not a tenant `Role` row. Tenant child tables reference their parent with a composite `(TenantId, ParentId)` FK (e.g. `UserRole → Role (TenantId, Id)`) | roles are tenant-owned; composite FKs make a cross-tenant reference impossible even if application code is wrong |
| D21 | 2026-12-04 | Sequelize 6 takes a cls-hooked style namespace, not AsyncLocalStorage directly; `@cbp/db/cls` adapts AsyncLocalStorage to that interface. `queryCounter` lives in `@cbp/db/test/queryCounter` (it hooks the Sequelize instance) | no extra dependency on cls-hooked (async_hooks based, unmaintained); docs corrected |
| D22 | 2026-12-04 | `IdempotencyKey.TenantId` is NOT NULL: the idempotency middleware is for tenant principals (staff, customer, partner); platform routes don't use it. `EmailOutbox.TenantId` is NULL for platform mail (e.g. a platform admin's reset). The reset link sits in `PayloadJson` until sent; the Week 5 worker blanks the payload after sending. **Note (Week 2):** reset links in `EmailOutbox.PayloadJson` are secrets at rest until sent, so (a) the Week 5 sending job blanks `PayloadJson` once a row is sent; (b) no `rpt.*` view or report endpoint ever exposes `EmailOutbox`; (c) unsent `PASSWORD_RESET` rows are expired together with their reset token (30 min) and are never sent after it | platform actions are rare, audited and run under Bypass; keeps the key table strictly tenant-scoped |
| D23 | 2026-12-04 | Migration `down()` reads row counts from `sys.partitions`, not `COUNT(*)` | RLS makes a migrator session without tenant context see zero rows; `COUNT(*)` would report "empty" and drop real data |
| D24 | 2026-12-04 | Dates use a `DATETIME2(3)` Sequelize type (`@cbp/db/types`) that binds plain UTC strings | Sequelize's mssql `DATE` is `DATETIMEOFFSET` and binds strings with an offset; integration test 7 proves the round-trip |
| D25 | 2026-12-04 | Append-only/system tables (`RefreshToken`, `PasswordResetToken`, `AuditLog`, `IdempotencyKey`, `EmailOutbox`) and the link table `UserRole` (insert/delete only) carry `CreatedAtUtc` but not the full Created/Updated-By set; editable rows (`TenantSetting`, masters) carry `RowVersion` | there is no "edit" of these rows by a person; the audit log records who granted a role |
| D26 | 2026-12-04 | Known risk, accepted for now: any `cbp_app` session can set `Bypass`, so RLS is a second wall against bugs, not against code that deliberately sets it. Mitigations: D16 (one file sets session context, test-enforced), no string-built SQL (lint), every bypass logged. Week 8 hardening candidate: a separate `cbp_jobs` login and a predicate that honours Bypass only for it | splitting logins now needs a second pool per service; revisit in the security pass |
| D27 | 2026-12-04 | Tenant guard limits, accepted (RLS is the wall there): aggregates (`sum/min/max`) and `sequelize.query({ model })` run no hooks; includes aren't checked by the guard (composite FKs + RLS cover them). Lint bans `hooks: false`, `increment/decrement`, `unscoped`; the guard rejects a transaction other than the scope's and `skipTenantCheck` outside system context. Webhook routes (Week 4) get their own limiter because they mount before the global one. The global `UQ_User_Email` lets a tenant learn an email exists elsewhere: the Week 2 user-create endpoint returns a fixed 409 `DUPLICATE` (accepted with D13/Q16) | from the Week 1 tenancy audit |
| D28 | 2026-12-04 | Forgot-password writes an `EmailOutbox` row now (template key `PASSWORD_RESET`, payload `{ name, resetUrl, expiresInMinutes }`); the `EmailTemplate` table, its seed and the sender job ship in Week 5 with email. Until then reset emails queue but are not sent | keeps the auth flow complete and testable without pulling email forward |
| D29 | 2026-12-04 | Upload entities are enabled one by one, each with its owning module's permission, when that module ships (`ENTITY_CONFIG` permission `null` = disabled → 400). Week 1 enables only `tenant-logo` (`Settings:edit`) | avoids an upload endpoint for records that cannot reference the file yet |
| D30 | 2026-12-04 | Auth race and oracle fixes from the Week 1 reviews (see tenancy-and-security.md → Race rules): login completes in one compare-and-set on the verified hash; inactive accounts get the same 401 as a wrong password (refresh and authenticated requests still return 403 `ACCOUNT_INACTIVE`, where the caller is already proven); access tokens with `iat` in the same second as a password change are rejected; logout revokes the family; forgot-password is asynchronous with a 60 s per-account cooldown. Accepted: a wrong password for a real account runs one extra UPDATE (failure counter) that an unknown email does not; bcrypt time dominates and the per-IP limiter caps sampling | adversarial + tenancy review findings |
| D31 | 2026-12-04 | Platform actions on a tenant (`TENANT_CREATED`, `TENANT_VIEWED`) are audited under that tenant's `TenantId`, deliberately: a tenant's audit log shows platform access to its data. The platform admin is identified by user id; the tenant-facing audit viewer (later) shows it as "Platform support" | transparency for the client's tenants |
| D32 | 2026-12-04 | Tenant `defaultTimeZone` must be a name from the TimeZone master (`Asia/Kolkata`, `UTC` today). `Intl` alone is too loose (lower-case, legacy aliases like `Asia/Calcutta`, offsets) and Node's ICU canonicalises to the legacy names. Emails are ASCII-only (`allowUnicode: false`) to stop homoglyph look-alikes | adversarial review |
| D33 | 2026-12-04 | Orphaned upload files (written by `/uploads/:entity` but never referenced by a saved record, e.g. a form abandoned after upload) are left in place for now. A cleanup job lands in Week 8 hardening: it deletes files under `UPLOAD_ROOT/<tenant>/` older than 24 h that no record references | they are tenant-scoped, unlisted, size-limited and re-encoded, so they are harmless; they only accumulate disk until the job exists |
| D34 | 2026-12-04 | Simple tenant masters (Area, Region, Territory, FilmTerritory, CinemaType, CinemaTier, PaymentMode, SeatCategory, SalesChannel) all have a **required** `Code` (upper-case, `[A-Z0-9_-]`, ≤ 20) and `Name`, both unique per tenant. The mockups mark some codes optional; we require them because other screens, reports and the partner API refer to masters by code. Updates are a whole-record `PUT` (fields left out become NULL), with `rowVersion` | stable references; one simple rule for every master |
| D35 | 2026-12-04 | The system sales channels (WEB, APP, POS, BMS, DISTRICT) are seeded per tenant inside the tenant-create transaction (`IsSystem = 1`). They keep name, code and type, and stay active. Tenants created before this change would need them inserted by a one-off script; no such tenant exists in any deployed database yet | bookings, partners and prices refer to these channels by code, so every tenant must have them |
| D36 | 2026-12-04 | Global masters are readable by **any** signed-in staff user (`authorize.self()`), not only `Masters:read`. Writes stay platform-only. Tenant `defaultTimeZone` validation still uses the seeded zone list (D32): a zone added by a platform admin is usable for cinemas (FK to `TimeZone`) at once, and for tenant defaults after the next release | reference data (cities, states, currencies) fills dropdowns on cinema, company and movie forms for users whose roles have no Masters permission; it holds nothing tenant-specific |
| D37 | 2026-12-06 | Company tabs (GST, contacts, documents) are saved as a whole list per tab (`PUT { rowVersion, items }`): one transaction deletes the tab's rows and inserts the new list, compare-and-setting the company's RowVersion; row ids change on every save and the audit row keeps before/after. A company's PAN cannot change while it has GST registrations (each GSTIN embeds the PAN). Company documents are downloadable by anyone with `Masters:read` | matches the mockup's tab-save UX with one simple concurrency rule; per-row ids are not referenced anywhere else; a tighter document permission can come with the role editor if the client asks (Q-list) |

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
| Q20 | Company documents (PAN/GST/bank scans) are downloadable by any role with `Masters:read` (D37). Should they need a separate permission (e.g. only tenant admin and accountant)? | nothing now; a narrower permission is a small change |

## Out-of-scope requests (log here, don't build)

| Date | Request | Status |
| --- | --- | --- |
| | | |
