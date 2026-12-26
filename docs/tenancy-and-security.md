# Tenancy & security

The client's top requirement: **no tenant can ever see or change another
tenant's data**, and the system resists common attacks. Two walls for tenancy
(application + database), and a standard set of hardening for everything else.

## Principals

| Principal | How it authenticates | Tenant comes from |
| --- | --- | --- |
| Staff user | email + password → JWT (aud `staff`) | `User.TenantId` in token, re-checked against DB each request |
| Platform admin | same, `User.IsPlatformAdmin = 1`, `TenantId` NULL (D20) | none; acts only through `/api/admin/platform/*`: tenants (create, list, get) and the global masters |
| Customer | email + password → JWT (aud `customer`) | `Customer.TenantId`; must match the host's tenant |
| Guest buyer (D113) | guest session token (customer key pair, `typ = guest`, 24 h) | `GuestSession.TenantId`; must match the host's tenant |
| Anonymous visitor (customer app) | none | request host → `TenantDomain` (normalised, then cached per process for 45 s, at most 1000 hosts, LRU; unknown hosts are kept apart, so made-up ones can't push out real ones; A5.5, D122). The proxy should pass on only the companies' own addresses |
| Payment gateway (D137) | HMAC signature over the raw body with the key of the account named in the address | `PaymentGatewayConfig.TenantId` of that account, used only after the signature is valid |
| Partner / POS | API key + HMAC signature | `PartnerApiKey → Partner.TenantId` |

**Never** accept a tenant id from the request body, query string or a custom
header. A customer or guest token used on another tenant's domain is rejected (401).
The booking service reads the company from the address the request was sent to, so the reverse proxy must pass the
original `Host` on (IIS ARR: `preserveHostHeader` on); `X-Forwarded-Host` is ignored. Without it every company's website answers 404.

## Request tenant context

`tenantContext` middleware (in `@cbp/common`) builds `req.ctx`:

```js
req.ctx = { tenantId, principalType, userId | customerId | guestSessionId | partnerId, roles, cinemaIds, requestId }
```

Services receive `ctx`, never `req`. Every service function that touches tenant
data takes `ctx` as its first argument.

### Layer 1 — application
- `withTenant(ctx, where)` → `{ ...where, TenantId: ctx.tenantId }`. Use it in every
  `findAll/findOne/count/update/destroy` on a tenant table.
- `create` sets `TenantId: ctx.tenantId` — never from input.
- Loading by id: `findOne({ where: withTenant(ctx, { Id }) })`; null → `NotFoundError` (404).
- **Cinema-level restriction:** staff with `UserCinema` rows see only those
  cinemas. `cinemaScope(ctx)` adds `CinemaId IN (...)` where relevant. A user
  with no cinema rows and no tenant-wide role sees nothing (not everything).
  The principal loader sets `cinemaIds = null` for the tenant-wide system roles
  `tenant_admin`, `accountant`, `report_viewer` (`IsSystem` roles only, D38), else
  the user's `UserCinema` ids. `tenantContext` turns a missing `cinemaIds` into `[]`
  (fail closed). `cinemaScope(ctx, 'Id')` on `dbo.Cinema` itself; the generic master
  service ANDs the scope with the caller's filter, never spreads it. Out of scope → 404.
- A Sequelize `beforeFind`/`beforeUpdate`/`beforeDestroy`/`beforeCount` hook on
  every tenant model **throws** if the query's `where` lacks `TenantId`. Catches
  forgotten scopes in tests instead of in production. (Bypass only with an
  explicit `{ skipTenantCheck: 'reason' }` option, used by platform/jobs, grep-able.)
  A bulk `update` that sets `TenantId` to anything but the transaction's own tenant throws
  too, also under the system context and with `skipTenantCheck` (rows never move between
  tenants); so does saving a loaded row whose `TenantId` was changed.
  The same checks wrap `aggregate` (`sum`/`min`/`max`/`count`) and `increment`/`decrement`,
  which run no hooks of their own. Under the system context (Bypass, where RLS no longer
  filters) every included tenant model must carry its own `TenantId` in `include.where`, or the
  root query gives a `skipTenantCheck` reason (A3). Raw `sequelize.query` is not guarded: it
  must carry `TenantId = :tenantId` (lint and review). Models keep their secret-column exclusion even with their own `defaultScope`.

### Layer 2 — SQL Server Row-Level Security
Defence in depth in case layer 1 has a bug.

```sql
CREATE SCHEMA sec;
CREATE FUNCTION sec.fn_tenant_predicate(@TenantId INT)
RETURNS TABLE WITH SCHEMABINDING AS
RETURN SELECT 1 AS ok
WHERE @TenantId = CAST(SESSION_CONTEXT(N'TenantId') AS INT)
   OR (CAST(SESSION_CONTEXT(N'Bypass') AS BIT) = 1          -- jobs/platform only, and only
       AND (USER_NAME() IN (N'cbp_system', N'cbp_migrator')  -- for these users (D51)
            OR IS_MEMBER(N'db_owner') = 1));

CREATE SECURITY POLICY sec.TenantPolicy
  ADD FILTER PREDICATE sec.fn_tenant_predicate(TenantId) ON dbo.Cinema,
  ADD BLOCK  PREDICATE sec.fn_tenant_predicate(TenantId) ON dbo.Cinema AFTER INSERT,
  ADD BLOCK  PREDICATE sec.fn_tenant_predicate(TenantId) ON dbo.Cinema AFTER UPDATE,
  ...   -- one set per tenant table (generated by a migration helper)
WITH (STATE = ON);
```

- When `SESSION_CONTEXT('TenantId')` is NULL the predicate is false → **no rows**.
  Fail closed.
- `@cbp/db.withTransaction(ctx, fn)` opens a transaction and first runs
  `EXEC sp_set_session_context @key=N'TenantId', @value=@t;` on that connection,
  `EXEC sp_set_session_context @key=N'Bypass', @value=0;` and clears both
  afterwards, whether `fn` succeeded or failed; if clearing fails the connection is closed so
  the pool discards it. When `fn` failed, its error is the one the caller sees (a deadlock 1205
  must reach the retry), and a clear failure is only logged; when `fn` succeeded, a clear
  failure aborts the commit.
  Uses Sequelize CLS — an AsyncLocalStorage adapter in `@cbp/db/cls`, because
  Sequelize 6 expects a cls-hooked style namespace (D21) — so every query in `fn`
  uses that connection. Only `packages/db/src/context.js` sets session context (D16).
- `@cbp/db.withSystemContext(reason, fn)` is the same with `TenantId = NULL`,
  `Bypass = 1`, and logs `reason`. Pre-tenant lookups (D13) use it through one
  module of named functions (`@cbp/db/system`).
- **Bypass is tied to a login (D51).** Session keys can be set by any statement on a
  connection, so a Bypass the predicate trusted from anyone would turn one stacked SQL
  injection through the app login into a read of every tenant. The predicate honours Bypass
  only for the database users `cbp_system` (the services' system pool, `DB_SYSTEM_USER`),
  `cbp_migrator` (migration pre-checks, `runBypassed`) and `db_owner` members (who can switch the
  policy off anyway). `withSystemContext` runs on its own pool logged in as `cbp_system`; the
  app login `cbp_app` setting the key sees nothing (`rls.int.test.js`). At boot each service
  checks both pools (`assertDatabase`): the app pool must not be `cbp_system`, `cbp_migrator`,
  `dbo` or a `db_owner` member, and the system pool must be `cbp_system`. In production a wrong
  pairing stops the boot; elsewhere it is logged. Each service holds two pools, so a server
  sized for N connections per service now needs up to 2N (the system pool is idle except for
  jobs and `/platform/*`). A key it can still set
  is `TenantId`: an injection could switch to another tenant's rows, which only the no-SQL-from-
  strings rule prevents. Append-only tables (`AuditLog`, `SeatStatusHistory`, `ShowTaxRule`
  apart from closing a version) refuse UPDATE/DELETE through triggers, for every login.
- There is **no per-request transaction middleware**. The DB work of a request runs in
  explicit `withTransaction(ctx, fn)` calls:
  - the principal loader (`loadStaffPrincipal`) runs its user/roles/permissions query in
    one, under the token's tenant;
  - each service function opens its own around its reads and writes (re-entrant for the
    same tenant, so helpers it calls join it);
  - idempotent writes go through `respondIdempotent`, which opens it and stores DONE inside.

  The tenant guard (`@cbp/db` model hooks) throws on any tenant-model query that runs
  outside a `withTransaction`/`withSystemContext` transaction, or in a transaction other
  than the scope's. A forgotten wrapper therefore fails in tests instead of running with
  no session context (RLS would return nothing anyway, fail closed). Reads are cheap under RCSI.
- `Bypass` is set only by background jobs, `/platform/*` handlers and the lookups in `@cbp/db/system` before the company is known (D13), and every
  bypass is logged.
- **Test:** `packages/db/tests/rls.int.test.js` reads Tenant, TenantSetting and User with
  tenant A's context and asserts only A's rows come back, and with no context, zero rows from
  every policy table. Test 3b refuses a NULL-tenant row under a tenant context, and
  `migrations.int.test.js` checks every TenantId table has 1 filter + 2 block predicates.
  `tenantTables.int.test.js` (F6) closes the other side: every table, in any schema, is either on its
  explicit global list (platform masters) or has `TenantId NOT NULL` with the three predicates
  on that column; `Tenant` (on `Id`) and the D15 nullable identity tables are listed by name.
  A new table without `TenantId` fails it until someone lists it as global on purpose.
  The fail-closed test reads the policy's table list from `sys.security_predicates` with the
  **migrator** login. The app login (`cbp_app`) gets no `VIEW DEFINITION`: it never needs the
  catalog, and seeing the predicate definitions would only help an attacker who already has
  SQL injection. The block-predicate test changes one row whose key exists only in tenant A,
  so the error it asserts is the block predicate itself, not a unique key that fires first.
- **Child tables carry `TenantId` too** (`Seat`, `ShowSeat`, `BookingSeat`,
  `StockLedger`, …). It's 4 bytes a row and keeps one simple rule: every
  non-global table is covered by the security policy. No exceptions without an
  entry in decisions.md.

## Authentication

- Passwords: bcrypt cost 12. Min 10 chars; reject the top common-password list. Every hash
  and compare runs on a worker-thread pool (`@cbp/common/auth/hashPool`, `BCRYPT_THREADS`
  default 2), never on the event loop: a burst of logins can't stall the other requests of
  the process (A42). More than `BCRYPT_MAX_QUEUE` (64) waiting → 503 `SERVICE_BUSY`. The
  unknown-account stand-in hash is made at boot. A stored value that isn't a
  bcrypt hash matches no password (the compare still does the same work): rows from before D95
  can hold the marker `!INVITED` and are refused until an admin sets a password.
- Access token: JWT **RS256**, 15 min, claims `sub, typ (staff|customer), tid, ver, aud, iss, jti`.
  One key pair per audience (A2.3, D56): the staff private key lives only on backoffice, the
  customer pair only on booking; every service verifies staff tokens with the staff public key.
  The header's `kid` (audience + key thumbprint) picks the key from **that audience's** set, so a
  token signed with the customer key is refused as staff whatever its claims. Keys are
  validated at boot (RSA ≥ 2048 bits, private matches public, A17).
  `ver` is the user's `TokenVersion` when the token was minted; the per-request principal reload
  refuses a token whose `ver` isn't current (D52). Logout, refresh-token reuse, email change,
  deactivation and a new password bump `TokenVersion`, so every access token already issued
  stops working on its next request, not when it expires (A6). An integer comparison: no Node
  and SQL Server clocks to agree (A8).
  Private key only on backoffice (staff) and booking (customers); other services
  verify with the public key.
- Refresh token: random 256-bit, stored **hashed**, httpOnly + Secure + SameSite=Strict
  cookie on web/admin; **rotated** on every use. Reuse of an old refresh token
  revokes the whole token family (stolen-token detection). A family (one login) ends
  `REFRESH_FAMILY_MAX_AGE` (90 days) after the login however often it rotates (A2.8). Rotation
  requires the user and tenant to be ACTIVE under the user-row lock; a token that was logged
  out, deactivated or given a new password meanwhile is refused without being treated as theft
  (A15). Login, logout, reuse and password changes write their audit row in the same transaction as the change (A35).
- `authenticate` reloads the user/customer each request (status, roles, cinemas)
  so deactivation and permission changes are immediate.
- **Refresh grace (D87):** a token presented again within `REFRESH_REUSE_GRACE_SECONDS` (default 30,
  0 = off) of its own rotation is a lost response or a second tab: the session goes on. Later than
  that, or after a logout or a new password, it is reuse and the family is revoked. The trade-off: a stolen
  token used within those seconds of the real rotation is not caught by that reuse.
- Login throttling (A2.2, A9): per IP (flood guard on refused logins only, so a shift signing in
  from one office address is never locked out; D87); per (account, IP) in
  memory (5 free attempts, then each attempt waits 1 s, 2 s, 4 s … up to 15 min after the
  previous one; F4: the attempt is counted the moment it starts, synchronously before any await,
  and cleared when it succeeds, and at most 4 logins per (account, IP) run at once, so a burst
  sent at the same instant gets no more guesses through than a slow stream: ~15 per 15 min,
  and one address can't lock a real user out. A throttled or over-the-cap attempt counts
  nothing anywhere, does no password work and gets **429 with `Retry-After`** (D96), so a person with the right
  password is told to wait instead of "wrong password"; the answer is the same whether the account
  exists or not. An attempt that fails before the password was judged, because the database was
  down or too slow, is given back; a 503 from a busy hash pool still costs it); per account in the DB (more
  than 50 attempts in 15 min → locked 15 min). The DB counts each attempt *before* the password
  is checked, in one UPDATE, so a concurrent burst can't overshoot the lock; a successful login
  resets it. The attempt that locks an account is audited (`ACCOUNT_LOCKED`) and logged as a
  warning, or as an error when the account was already locked in the last 24 hours (alert on
  it). The current password asked for when you change your own email or password is counted, locked and audited
  the same way: it is a password guess too (D87). Unknown account and wrong password return the same 401 and
  take the same time (dummy bcrypt compare).
- **Who sets a password (D95).** No emails and no links:
  - whoever creates a user gives the password (`POST /users`, and `admin.password` in
    `POST /platform/tenants`); the user can sign in at once;
  - an admin sets a new one with `POST /users/:id/reset-password`: never their own, never a
    `tenant_admin`'s, and only for a user they may change (cinemas, roles, permissions);
  - a platform admin sets a `tenant_admin`'s with
    `POST /platform/tenants/:id/admin-password` (found by email; anyone else is 404);
  - you change your own with `POST /auth/change-password` and your current password.
- Setting a password bumps `TokenVersion`, revokes every refresh token and clears the login lock in
  one transaction, with its audit row (`USER_PASSWORD_SET`, `TENANT_ADMIN_PASSWORD_SET`,
  `PASSWORD_CHANGED`). The in-memory delay per (account, IP) is not cleared: someone who has just
  failed many times waits it out before the new password works from that address. Changing your own starts one new session for the caller in that same
  transaction, so only the *other* sessions end.
- The hash is made before the writing transaction opens, so a full hash pool (503) changes nothing.
  A password is never in a response, log line, audit row or error. There is no forced change, no
  history and no expiry.

Staff routes (backoffice, `/api/admin/auth`): `POST login`, `POST refresh`,
`POST logout` (pre-login: validated and rate-limited, no `authenticate`), and for any
signed-in staff user or platform admin `POST change-password` and `GET me`. The refresh token travels only
in the cookie `cbp_rt` (httpOnly, Secure, SameSite=Strict, `Path=/api/admin/auth`),
never in a body. `refresh` and `logout` act on the cookie alone, so they also require
`Content-Type: application/json` and an `Origin` in `CORS_ALLOWED_ORIGINS` (A7): SameSite=Strict
still sends the cookie from a sibling subdomain, and an HTML form can post without a CORS
preflight but can't send a JSON content type. Every response is `Cache-Control: no-store` (A12).
Rotation is a compare-and-set on the old row; losing that race is
treated as reuse, outside the refresh grace. A refresh token is honoured only when its `TenantId` equals its
user's (both NULL for platform admins): the composite FK can't check a NULL tenant.

Race rules (D30):
- Login: wrong password, unknown, locked **and inactive** accounts all get the same
  401 (an inactive-specific answer would confirm the password). Passwords over 72
  bytes are refused (bcrypt would truncate). The session is created by one
  transaction that compare-and-sets the `User` row on the password hash that was
  verified (plus active, not locked) and only then inserts the refresh token, so a
  login racing a new password never survives it.
- Refresh rotation locks the `User` row (UPDLOCK), compare-and-sets the old token,
  then inserts the successor, so a concurrent password change or family revoke always sees it.
  The admin app serialises refreshes across tabs with a Web Lock.
- Logout revokes the presented token's whole family.
- Changing your own password compare-and-sets the hash the current password was checked
  against and the `TokenVersion` read with it, so an admin's new password that commits first wins,
  and a sign-out meanwhile is not followed by a new session (401, D95). The admin app sends it under
  the same Web Lock as refreshes.
- Passwords must not equal the account email; passwords may not contain
  control characters and need 10 characters after trimming.

## Authorization

- Permission = (Module, Action). Actions: `read`, `create`, `edit`, `delete`;
  the last three need read. `create` is for a request that makes a new record, `edit` for every change to
  an existing one (D99). Modules
  are a fixed list in `@cbp/common/constants` (mirrors a CHECK constraint):
  `Dashboard, Users, Roles, Masters, Cinemas, Screens, Movies, Schedules, Pricing,
  Tax, Vouchers, Bookings, Refunds, Customers, Inventory, Purchasing, Reports,
  Partners, Settings`.
- `authorize(module, action)` validates names at **mount time** (typo = boot
  failure). `authorize.any([modules], action)` accepts any one of several modules, for reference data
  another module needs: seat categories are readable with `Masters:read`, `Screens:read` or `Schedules:read`, and sales channels with
  `Masters:read` or `Schedules:read` (a master's `readableWith`), so staff see seat maps in colour and can price a
  show and choose its channels without reading company records (D87, D111). The lists a voucher can be limited to (cinemas, films, seat
  categories) are readable with `Vouchers:read` too (D142).
  The action may be a list too: the list of assignable roles accepts `create` or `edit`.
- System roles seeded per tenant: `tenant_admin` (all), `cinema_manager`,
  `box_office`, `inventory_manager`, `accountant`, `report_viewer`. Tenants can
  create custom roles. Nobody can grant a permission they don't hold, or change
  their own roles. Enforced in `users.service.js` / `roles.service.js` (D41): granting or
  removing a role, and creating or editing one, needs every permission involved; nobody
  changes their own roles, cinemas or status, or a role they hold; cinema-restricted
  callers manage only users inside their cinemas and never grant tenant-wide roles; the
  last active `tenant_admin` is protected with a lock. Roles, tax policies, film rebates, companies, brands, new
  cinemas and the company's own lists (areas, territories, cinema types, seat categories with their icons, vouchers, sales
  channels, the states of a film territory; D105) belong to every cinema, so changing them also needs a tenant-wide user: whatever a custom role
  grants, staff limited to some cinemas get 403. Films, distributors and people are the exception the client asked for: the right to films is enough (D124). A role edit re-checks "not a role
  you hold" after its compare-and-set with a locking read, and a user change holds the
  target's roles (`LOCK.HOLD`), so neither check can be raced (A31). Changing your own email
  or password needs your current password; a peer can't change a `tenant_admin`'s email or
  password (D55, D95).
- Customer-only routes check `typ = customer` and ownership (`Booking.CustomerId = ctx.customerId`).
- Platform admins (`TenantId NULL`, D20) hold **no** tenant permissions:
  `authorize()` always denies them. Platform routes use `requirePlatformAdmin()`
  as their authorize step (401 when not signed in, 403 for any other principal). `GET /auth/me` uses `authorize.self()` (any signed-in
  staff user, own record only).

System role permissions (R = read, C = create, E = edit, D = delete), from `SYSTEM_ROLES`
in `@cbp/common/constants`, copied into each tenant's `RolePermission` rows at
tenant creation:

| Module | `tenant_admin` | `cinema_manager` | `box_office` | `inventory_manager` | `accountant` | `report_viewer` |
| --- | --- | --- | --- | --- | --- | --- |
| Dashboard | RCED | R | R | R | R | R |
| Users | RCED | R | — | — | — | — |
| Roles | RCED | — | — | — | — | — |
| Masters | RCED | R | — | R | — | — |
| Cinemas | RCED | RCE | R | R | R | — |
| Screens | RCED | RCED | R | — | — | — |
| Movies | RCED | RCE | R | — | — | — |
| Schedules | RCED | RCED | R | — | — | — |
| Pricing | RCED | RCE | R | — | R | — |
| Tax | RCED | R | — | — | R | — |
| Vouchers | RCED | R | R | — | — | — |
| Bookings | RCED | RCE | RCE | — | R | — |
| Refunds | RCED | RCE | — | — | RCE | — |
| Customers | RCED | R | R | — | — | — |
| Inventory | RCED | R | — | RCED | — | — |
| Purchasing | RCED | — | — | RCED | R | — |
| Reports | RCED | R | — | R | R | R |
| Partners | RCED | — | — | — | — | — |
| Settings | RCED | — | — | — | — | — |

## Partner API security — see partner-api.md
API key (prefix + secret, stored encrypted: checking a signature needs the secret itself), HMAC-SHA256 request signature over
`timestamp + method + path + sha256(body)`, ±5 min clock window, nonce replay
check via idempotency, optional IP allow-list, per-key rate limit.

## Input & output hardening

- Joi validation on body, params and query for every route; `stripUnknown: true`,
  explicit max lengths, numeric bounds, array `max` sizes (e.g. max 10 seats per hold).
- `express.json({ limit: '100kb' })`; uploads handled separately.
- `helmet()` with a strict CSP on the SPAs (served by the proxy — provide header
  config in deploy docs). `hpp` against parameter pollution.
- CORS: explicit origin list per environment; credentials only for the web/admin origins.
- Error handler never leaks stack traces, SQL errors or internal ids; logs them
  server-side with the request id.
- Logs never contain passwords, tokens, full card data (we never see card data —
  hosted gateway checkout), gateway secrets, or full request bodies of auth routes.
- Secrets at rest (gateway keys, partner signing secrets): AES-256-GCM with
  `CREDENTIALS_ENCRYPTION_KEY`; write-only through the API (UI shows "set"/"not set").
- Dependency hygiene: `npm audit --audit-level=high` in CI, dev dependencies included; lockfile
  committed; pin majors.

## Rate limiting (no Redis)

`express-rate-limit` with our bounded in-memory store per process (A44, D60): fixed windows,
at most 50 000 keys per limiter; past that the oldest windows are dropped, so a flood from
many addresses can't grow the heap (a flood that wide is the proxy/firewall's job). Limits are
per instance, which is acceptable for the first deployment (document it). If the client runs
several instances, the per-account login lockout still holds because it's stored in the `User`
row, not memory. The global limiter runs before the JSON body is parsed (A5.10); the limiters of single routes run after it.

| Scope | Limit (default, configurable) |
| --- | --- |
| Global per IP | `RATE_LIMIT_PER_IP_PER_MIN`: 300 / min (backoffice 3000, booking 1200, partner 6000: an office, POS terminals and channel partners each sit behind a few NAT addresses; one admin screen makes about 13 requests) |
| In flight per IP | `MAX_IN_FLIGHT_PER_IP`: half of `MAX_IN_FLIGHT_REQUESTS`; more get 503 `SERVICE_BUSY` (D87) |
| Refused logins per IP | `LOGIN_FAILURES_PER_IP_PER_15MIN`: 100 / 15 min; successful logins, 429 and 5xx don't count |
| Refresh, logout per IP | `SESSION_REQUESTS_PER_IP_PER_15MIN`: 3000 / 15 min |
| Login per account and IP (IPv6 by /56) | 5 failures, then a doubling delay up to 15 min (memory); a retry while waiting is 429 with `Retry-After` and doesn't count (D58, D96) |
| Login per account | > 50 attempts / 15 min → lock 15 min (DB, counted before the password check) |
| New guest sessions per IP (D120) | `GUEST_SESSIONS_PER_IP_PER_HOUR`: 300 / hour |
| Public show list per IP (D120) | 300 / min, 50 shows a page |
| Seats held at once, and for how long (D123) | booking-engine.md → Hoarding |
| Seat hold per guest session | 20 / 10 min |
| How a payment stands, per guest session | 60 / min |
| Refused voucher codes (D142) | 10 / 10 min per guest session and 100 / hour per IP; only 422 answers count. In memory, so per process |
| Gateway messages per IP (D137) | 3000 / min: those of every company come from the gateway's few addresses |
| Refused gateway messages per IP and account | 60 / min; per account, so that one company's wrong key doesn't shut out the others |
| Partner per key | `PartnerApiKey.RateLimitPerMin` (default 600) |
| Uploads per principal (`staff:<id>`; per IP without one) | 60 / hour |
| User create, update and set password per staff member (D55, D128) | 200 / hour, and 30 / hour of answers that could be used to guess (409, or 400 to a request with `currentPassword`) |
| Change your own password per person (D95) | 30 / hour, its own bucket |

`TRUST_PROXY=1` so `req.ip` is the real client behind exactly one proxy.
Node ports must not be exposed directly. Set `TRUST_PROXY` to the exact number of proxies in
front of the services (e.g. 2 for a load balancer plus IIS ARR) (A2.15): one too few and every
client shares the proxy's address, so one bucket (and one login throttle) serves everybody; one
too many and a client can pick its own address with `X-Forwarded-For`. Check it at deploy by
logging in from two machines and comparing the `Ip` of the two `AuditLog` rows.

**A password set by an admin** also ends the waiting time of that account's failed logins, from every address (D128; in this process only: the script for platform admins can't reach a running service, whose
wait ends after 15 minutes at most). Changing your own password needs one that differs from the current one (400).

**A platform admin without access** (D128): `npm run platform:manage-admin` on the server sets a new password (which also makes a deactivated account active again) or deactivates the account; both end its sessions and are audited with the status before and after. The last active one can't be deactivated.

**Reading across modules** (D128): a role that needs a name to do its work may read the list it comes from: cinemas with Screens, Schedules, Movies, Tax or Users; screens with Schedules or Cinemas; films with
Schedules or Tax; seat categories with Cinemas too, sales channels with Screens too; screen formats, a film's classification and its channels with Schedules. Without `Cinemas:read` a cinema's GSTIN, FSSAI,
phones, email and remarks come back empty. `src/http/sharedReads.js` holds the rule; writing needs the module itself, and the limit to some cinemas still applies.

## Uploads (local shared folder)

- `POST /api/admin/uploads/:entity` with an **allow-listed** entity
  (`tenant-logo`, `company-logo`, `brand`, `cinema`, `movie-poster`, `movie-still`, `person`,
  `product`, `company-document`, `movie-certificate`). The entity decides the folder and permission, so it is
  validated first and the permission is checked for it next (A76). `company-logo`, `brand` and `company-document` also need a user who isn't limited to some cinemas, like the records they belong to (403, D128).
  An entity is enabled only once its owning module ships (D29): `company-logo`, `brand` and
  `company-document` (`Masters:edit`, Week 2); `movie-poster`, `movie-still` and `person`
  (`Movies:edit`, Weeks 2–3); `movie-certificate` (PDF, `Movies:edit`, scope v2 G9). `company-logo`,
  `brand` and `person` also accept `create`, since a new record's form carries them (D99). Not enabled yet → 400 `VALIDATION_ERROR` on `params.entity`:
  `tenant-logo` (`Settings:edit` once the tenant branding API that stores it ships, Week 5;
  A6.7), `cinema`, `product`. Platform admins → 403 (no tenant).
- multer **memory** storage, size limit `MAX_UPLOAD_MB`. Nothing touches disk
  before validation.
- Type decided by **magic number** (JPEG, PNG, WebP; PDF only for documents).
  Extension and MIME from the browser are ignored. **No SVG** (stored XSS).
  Wrong type, or a known magic number with a body that does not decode → 415
  `UNSUPPORTED_MEDIA_TYPE`; too large → 413 `PAYLOAD_TOO_LARGE`; over the per-user upload
  budget → 429.
- A record may only reference its own tenant's files: `assertOwnUploadPath(ctx,
  path, entity)` → 404 for another tenant's or a malformed path. Ownership is checked
  first, so the answer never reveals whether another tenant's file exists. A new reference
  must then be the `md` variant of a file that is on disk (400 otherwise), checked before
  the transaction (`src/files.js`). Stored paths bind the kind to the extension: image
  entities only as `-{variant}.webp`, `company-document` and `movie-certificate` only as `.pdf`.
- `sharp` runs with its cache off and 2 threads; at most 2 images encode at once, and a
  request that waits more than 10 s for a slot gets 503 `SERVICE_BUSY`. Inputs over
  16 megapixels are refused (415).
- Images re-encoded with `sharp` (strips metadata/EXIF, kills polyglots) into
  WebP variants: `thumb` 200px, `md` 600px, `lg` 1200px.
- **Two folders (D96):** images go to `UPLOAD_ROOT`, which the proxy serves; PDFs go to
  `UPLOAD_PRIVATE_ROOT`, which nothing serves. A service doesn't start when one is the other or lies inside it. The
  kind of file decides the folder, so a stored path is the same as before.
- Path: `{UPLOAD_ROOT}/{tenantId}/{entity}/{random32hex}-{variant}.webp`
  (documents: `{UPLOAD_PRIVATE_ROOT}/{tenantId}/{entity}/{random32hex}.pdf`, stored as uploaded after the magic-number check),
  written with flag `wx`. The DB stores the relative path only. The upload response
  has no public URL for documents.
- Read paths are parsed with a strict regex before touching the filesystem —
  no `..`, no absolute paths, ever.
- Public images (posters, logos) are served by the proxy as static files with
  long cache headers (names are random so they never go stale). Company
  documents (PDFs) are **not** public: served only through
  `GET /api/admin/masters/companies/:id/documents/:documentId/download` (authenticated,
  `Masters:edit` (D37), tenant- and company-checked, attachment, `no-store`, no `ETag`); film
  censor certificates likewise through `GET /api/admin/movies/:id/certificate/download`
  (`Movies:edit`, D84). Each download writes an audit row (`DOCUMENT_DOWNLOADED`), and staff who may not
  download get `filePath: null` in the lists. The proxy must serve only `*.webp` from `UPLOAD_ROOT` and
  nothing from `UPLOAD_PRIVATE_ROOT`.
- A file a save stops referencing (replaced logo or photo, removed poster, still or
  document) is deleted with **all its variants** after the **outermost** DB commit
  (`afterCommit` in `@cbp/db`; never after a rollback), and only if no row names it by
  then. That check is a locking read (`HOLDLOCK`) and the delete happens while its locks are
  held, so a save attaching the same file at that moment either commits first (the file stays)
  or waits and then finds it gone: the movie certificate save re-checks the file after its insert
  (`assertStillStored`, 400). A failed file delete only logs.

## Audit trail

`audit(ctx, { action, entity, entityId, before, after })` writes `AuditLog`
inside the same transaction for: every create/update/delete on masters,
price and tax changes, what staff do to refunds, manual seat blocks, role/permission changes,
partner key changes, logins (success/failure), and every platform bypass.
`crossTenant.int.test.js` performs every write in the backoffice API spec and requires an audit row
with that request's id; a new write route fails it until it is covered or listed there with a reason.
Sensitive fields are redacted from `before/after` and from every log line (`@cbp/common/logger`
`redact`): keys naming a password, passcode, token, authorization, cookie, secret, `*Encrypted`,
a private/encryption/API key, signature, HMAC, JWT, credential, CVV, card number, OTP or PIN
(word-start match: `pincode` stays readable), a reset/invite URL or link, or a bearer value
(hyphenated forms such as `x-api-key` included). **Customers' contact details** (D128): the name, mobile, email and UPI id of a customer, buyer, guest or payer are
hidden everywhere; in log lines also any `mobile`, `phone`, `vpa`, `upi` or `contact`. AuditLog keeps the mobiles and emails of staff and cinemas, because the history needs them. Hiding goes by the name
of the field: never put a phone number or a gateway's raw answer into a message text. Text is scrubbed too (A13): every string value,
the log message, and an error's message and stack lose `Bearer …` values, JWTs, `token=`/`key=`/
`code=`/`sig=` query values, 64+-character hex strings and the value SQL Server quotes in a
truncation error. Dates are kept as ISO strings and buffers (e.g. RowVersion) as base64.

**Long lists** (over 100 rows, D96) keep every row that **changed**, old and new, as `{ changed, total }`, and drop
the rows that are the same on both sides (at most 1,000 are kept; `changedTotal` then gives the real number).

**Personal data (D96).** Reading it: staff who can read masters but not edit them see a company's PAN and its
contacts' email and phones shortened, and can't search by PAN (a hidden value that can be searched can be
guessed letter by letter); a distributor's contact is shortened the same way without `Movies:edit`. A GSTIN contains the PAN and is not shortened, because it is printed on
every invoice; the mask is there to stop casual reading, not to hide the PAN from someone who looks for it.

**Removing it (design, not built; waits for Q39).** The log refuses UPDATE and DELETE, so a person's name, phone or PAN
in `BeforeJson`/`AfterJson` can't be blanked today. The plan, built together with the monthly purge:
- one procedure owned by `dbo`, which only the system login (`cbp_system`) may run; the triggers that refuse
  changes let through only that procedure and the purge;
- it takes a tenant, an entity and an id (for example one `CompanyContact`), replaces the values of a fixed list
  of personal fields in those rows with `[removed]`, and keeps who, when and what kind of change;
- it writes an audit row of its own (`PERSONAL_DATA_REMOVED`) naming the entity, never the values.
Which law applies, and from when, is a question for the client's lawyer.

## Security checklist before each release
- [ ] Every new route has authenticate + authorize + validate
- [ ] Every new tenant query uses `withTenant` / runs in `withTransaction`
- [ ] Cross-tenant tests added for new endpoints (tenant B gets 404)
- [ ] No string-built SQL (`npm run lint` passes)
- [ ] No secrets or tokens in logs
- [ ] `npm audit --omit=dev` clean or justified
