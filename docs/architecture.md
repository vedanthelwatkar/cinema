# Architecture

## Big picture

```
                 ┌──────────────┐   ┌──────────────┐   ┌───────────────────────┐
 Customers ────▶ │  apps/web    │   │  apps/admin  │◀─ │ Cinema staff          │
                 └──────┬───────┘   └──────┬───────┘   └───────────────────────┘
                        │                  │
   Client POS ─────┐    │                  │          Client reporting UI
   BookMyShow ──┐  │    │                  │                   │
   District ────┤  │    │                  │                   │
                ▼  ▼    ▼                  ▼                   ▼
          ┌─────────┐ ┌─────────┐ ┌────────────┐ ┌───────────┐ ┌───────────┐
          │ partner │ │ booking │ │ backoffice │ │ inventory │ │ reporting │
          │  :4005  │ │  :4001  │ │   :4002    │ │   :4003   │ │   :4004   │
          └────┬────┘ └────┬────┘ └─────┬──────┘ └─────┬─────┘ └─────┬─────┘
               └───────────┴─────┬──────┴──────────────┴─────────────┘
                                 ▼
                    ┌──────────────────────────┐      ┌───────────────────────┐
                    │ SQL Server (one database)│      │ Shared folder         │
                    │ RLS on TenantId          │      │ /uploads (images)     │
                    │                          │      │ private (PDFs)        │
                    └──────────────────────────┘      └───────────────────────┘
```

The server runs Windows (D98). A reverse proxy (IIS with ARR; nginx for Windows also works) sits in front and routes:

| Public path | Target |
| --- | --- |
| `/api/booking/*` | booking :4001 |
| `/api/admin/*` | backoffice :4002 |
| `/api/inventory/*` | inventory :4003 |
| `/api/reports/*` | reporting :4004 |
| `/api/partner/*` | partner :4005 |
| `/uploads/*` | static files from the shared folder (no Node) |
| everything else | built SPA bundles for web/admin |

Node processes must **not** be reachable directly — only through the proxy
(`TRUST_PROXY` relies on this; see tenancy-and-security.md).

## Service responsibilities

| Service | Owns (writes) | Reads | Callers |
| --- | --- | --- | --- |
| booking | Customer, Booking, BookingSeat, ShowSeat state, Payment, Refund, IdempotencyKey | shows, prices, tax, vouchers | web app, client POS |
| backoffice | Tenant, User, roles/permissions, all masters, Cinema, Screen, Seat, layouts, Movie*, Show, ShowPrice, PriceHistory, Tax*, Voucher, VoucherCode, VoucherScope, uploads; **creates ShowSeat rows when a show is opened** (D94) | — | admin app |
| inventory | Product*, Recipe*, Store, Supplier, PurchaseOrder, Grn, StockTransfer, StockAdjustment, StockLedger, StockBalance, FnbSale | cinemas, users | admin app, client POS |
| reporting | nothing (read-only DB login) | everything, via views | client reporting UI |
| partner | PartnerApiKey usage logs; bookings **through booking's service layer** | shows, availability | BookMyShow, District, POS |

**Rule:** a table has exactly one owning service for writes. Another service
that needs to change it calls the owner's **service module** (shared code in-process,
not HTTP). Example: partner imports `@cbp/booking-core` functions for hold/confirm.

To make that possible, the booking business logic will live in
`packages/booking-core` (hold, confirm, cancel, pricing), used by both
`services/booking` and `services/partner`. Keep HTTP concerns out of it. Holds, release, the seat map,
confirm, payments and vouchers are built; cancelling a booking follows (roadmap).

## Packages

| Package | Contents |
| --- | --- |
| `@cbp/db` | `sequelize` instance, every model + associations, migrations, seeders, `withTransaction(ctx, fn)` (sets SESSION_CONTEXT); reporting views are planned (Week 7) |
| `@cbp/common` | `env` (Joi), `logger`, `AppError` family, `errorHandler`, `requestId`, `authenticate`, `authorize`, `tenantContext`, `validate`, `rateLimiters`, `idempotency`, `upload`, `money` (paise helpers), `time` (UTC/business-day), `pagination`, `audit`, `jobs` (the runner of the background jobs), constants |
| `@cbp/booking-core` | `createBooking({ procedures, env })`: seat map, quote, hold, release, voucher on a hold, confirm, payment start and state, `settle`; `paymentJobs(env)`; the expiry job's statement. **Not built yet (roadmap):** cancel a booking |
| `@cbp/tax` | pure tax calculator (no DB): input = price + policy snapshot → breakup; the `TaxProvider`. `@cbp/tax/ticket` (reads the DB): a ticket's tax from the client's procedure, for backoffice and booking |

## Background jobs

Nothing to install or schedule beside the services: no cron, no Windows Task Scheduler, no separate worker programs. Two services run their jobs
themselves, on a timer, while they listen (D127). Each job is guarded by `sp_getapplock`, so only one instance runs it
even if the client scales out; the three that call the gateway take each row with a compare-and-set instead (D136), so several instances share the work. While a service is down its jobs wait, and run as soon as it starts again. No transaction is open during a call to the gateway (payments.md):

| Job | Where | Interval | Purpose |
| --- | --- | --- | --- |
| `releaseExpiredHolds` | booking | 30 s | HELD → AVAILABLE for expired holds; mark holds EXPIRED |
| `finishWebhooks` | booking | 30 s | settle the gateway's messages that were stored but not finished within 20 seconds, for 24 h (D137) |
| `reconcilePayments` | booking | 30 s | ask the gateway about payments that aren't captured, for 72 h; one with a noted capture is tried until settled (D116) |
| `sendRefunds` | booking | 1 min | send refunds that are due and follow them until final (D8) |
| `queueEmails` | booking | 15 s | turn the marks on new and cancelled bookings and on refunds into rows of `EmailOutbox`, with or without a mail server (D143) |
| `sendEmails` | booking | 15 s | skip queued emails whose show is over; with a mail server send the rest, at most 10 at once and 4 per company, tried again after 1 to 30 minutes (backoffice.md → Booking emails) |
| `closeShows` | backoffice | 5 min | OPEN shows that started 30 minutes ago or more and whose online booking has closed (D126), or that are over → CLOSED, audited (`SHOW_CLOSED`, no user), 500 a batch; show tax after Phase 1 |
| `releaseHouseSeats` | backoffice | 1 min | put house seats back on sale at the show's release time (booking-engine.md → House seats), one show per transaction; a busy screen waits for the next run |
| `purgeShowSeats` | backoffice | hourly | delete the `ShowSeat` and `ShowOnlineQuota` rows of shows that ended more than 90 days ago (D105, D111); a show with none left is marked (`SeatsPurgedAtUtc`) and never read again (D128) |
| `purgeIdempotencyKeys` | booking | hourly | delete expired keys (24 h TTL) |
| `purgeRefreshTokens` | booking | daily | delete tokens 7 days past expiry (a row another row still replaces waits for it) |
| `purgePasswordResetTokens` | booking | daily | delete password links 7 days past expiry; staff links stopped with D95, the table waits for customer password resets |
| `purgeEmailOutbox` | booking | daily | delete SENT, FAILED and SKIPPED rows 14 days after their last update; PENDING never |
| `purgeWebhookEvents` | booking | daily | delete the gateway's messages 90 days after they came (D137) |
| `purgeGuestSessions` | booking | daily | delete guest sessions an hour after they ran out, if they own no hold and no booking (D113); the others are marked `IsKept` and never read again (D128) |
| `blankHoldContacts` | booking | daily | blank name, mobile and email of holds that ended without a booking more than 30 days ago, unless money is still open: a live or unsettled payment, a refund not yet finished (D140) |

No sale waits for a job: an expired hold frees its seats by itself, and a show that is over can't be sold.

How jobs are built (A5.7, A59, A73, D62):
- `src/server.js` hands the jobs to `bootService`, which starts them once the service listens. Jobs live in
  `src/jobs/*.js` with unit tests and integration tests. `@cbp/common/jobs` has what they share: the runner (each job on its
  interval, never overlapping itself in one process, each run logged as `job done` / `job failed`, a failed
  one tried again after 5 minutes at most) and the loop of batches. Stopping waits for the runs in progress, 15 s at most.
- Purges change `TOP (4000)` rows per batch (under SQL Server's ~5000-lock escalation point, so a batch
  never takes a table lock on IdempotencyKey), one short `withSystemContext` transaction per batch, on an
  index range (`ExpiresAtUtc`; `UpdatedAtUtc` filtered to finished email; `EndedAtUtc` filtered to ended holds with contact details), at most 200 batches a
  run, so a backlog is worked off over several runs without long locks or log growth.
- Every batch first takes `sp_getapplock` (`@LockOwner = 'Transaction'`, `@LockTimeout = 0`): if
  another instance holds the job, this one skips instead of queueing (A60).

## Health and fatal errors (D128)

- `GET /health` says that the process runs. `GET /health/ready` also asks the database (one question at a time, 2 s at most, the answer kept 2 s): 503 while it can't be reached. The proxy should
  send requests only where it is ready; a service isn't restarted because the database is away.
- An error nobody caught (`uncaughtException`, `unhandledRejection`) is logged as `fatal error, stopping`; the service then finishes its requests and jobs as in a normal stop, 15 s at most, and ends with
  code 1. The Windows service must be set to restart it.

## Environment variables (validated in `@cbp/common/env`)

In development each service reads `services/<name>/.env` (copied from its `.env.example`; git-ignored)
through Node's `--env-file-if-exists` in its `dev` script. `npm run dev` starts all five. In production
the client sets real environment variables; no `.env` file is read (`loadDotEnv` skips it when
`NODE_ENV=production`, so set `NODE_ENV` in the real environment, A14).

| Var | Notes |
| --- | --- |
| `NODE_ENV` | `development` / `test` / `production`; required, no default (A2.5) |
| `PORT` | per service |
| `HOST` | the address to listen on. Default `127.0.0.1`: only this machine (in production the reverse proxy) reaches the service. Set it when the proxy is on another machine; then the firewall must keep everyone else out |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | app login (RLS applies) |
| `DB_SYSTEM_USER`, `DB_SYSTEM_PASSWORD` | system login `cbp_system` for `withSystemContext` (RLS Bypass counts only for it, D51); required in production |
| `DB_REPORTING_USER`, `DB_REPORTING_PASSWORD` | reporting only: read-only login. **Planned** (Week 7, reporting service); not in `@cbp/common/env` yet |
| `DB_MIGRATION_USER`, `DB_MIGRATION_PASSWORD` | migrations/seeders only (`cbp_migrator`, DDL rights); Joi-validated by `packages/db/config/config.js` (sequelize-cli) and read by the integration scripts, **not** by `@cbp/common/env`; never used by a running service |
| `DB_POOL_MAX`, `DB_POOL_MIN` | per process: 15 / 2 (backoffice, inventory, reporting), 40 / 5 (booking, partner); see Capacity |
| `DB_POOL_ACQUIRE_MS`, `DB_POOL_IDLE_MS`, `DB_CONNECT_TIMEOUT_MS` | 5000 / 60000 / 10000: no connection within the acquire time → 503 `SERVICE_BUSY` + `Retry-After` (A5.2) |
| `MAX_IN_FLIGHT_REQUESTS` | per process, 200 (booking, partner: 400); more get 503 before their body is read |
| `MAX_IN_FLIGHT_PER_IP` | of those, at most this many from one IP; default half of `MAX_IN_FLIGHT_REQUESTS` (D87) |
| `GUEST_SESSIONS_PER_IP_PER_HOUR` | booking only, 300: new guest sessions per IP address and hour (D120) |
| `RATE_LIMIT_PER_IP_PER_MIN` | per process, 300 (backoffice 3000, booking 1200, partner 6000); see tenancy-and-security.md → Rate limiting (A44) |
| `DB_ENCRYPT`, `DB_TRUST_SERVER_CERTIFICATE` | TLS to SQL Server; defaults `true` / `false` |
| `JWT_STAFF_PRIVATE_KEY_PATH` | backoffice only (it mints staff tokens) (A2.3) |
| `JWT_STAFF_PUBLIC_KEY_PATH` | every service (verify staff tokens) |
| `JWT_CUSTOMER_PRIVATE_KEY_PATH`, `JWT_CUSTOMER_PUBLIC_KEY_PATH` | booking only (customer tokens): a leak from the internet-facing service can't mint staff or platform-admin tokens |
| `JWT_STAFF_PREVIOUS_PUBLIC_KEY_PATH`, `JWT_CUSTOMER_PREVIOUS_PUBLIC_KEY_PATH` | optional, during a key rotation: tokens name their key in `kid`, so tokens signed with the previous key keep verifying; remove after `ACCESS_TOKEN_TTL`. Keys are checked at boot: RSA ≥ 2048 bits and the private key matches the public key (A17). The old `JWT_PRIVATE_KEY_PATH` / `JWT_PUBLIC_KEY_PATH` are refused at boot |
| `JWT_ISSUER`, `ACCESS_TOKEN_TTL` (15m, 1m–60m), `REFRESH_TOKEN_TTL` (30d, 1h–90d) | bounded at boot (A2.8) |
| `REFRESH_FAMILY_MAX_AGE` | default 90d (1d–365d, ≥ `REFRESH_TOKEN_TTL`): a login's refresh family ends this long after the login, however often it rotates |
| `BCRYPT_COST` | default 12; must be ≥ 12 outside `NODE_ENV=test` |
| `BCRYPT_THREADS`, `BCRYPT_MAX_QUEUE` | bcrypt worker threads (default 2) and the queue bound before 503 (default 64); add threads if many staff sign in at once and the server has the cores |
| `LOGIN_FAILURES_PER_IP_PER_15MIN`, `SESSION_REQUESTS_PER_IP_PER_15MIN` | backoffice: 100 refused logins, 3000 refreshes / logouts per IP and 15 minutes (D87) |
| `REFRESH_REUSE_GRACE_SECONDS` | default 30 (0–60, 0 = off): a just-rotated refresh token presented again is not treated as theft (D87) |
| `CREDENTIALS_ENCRYPTION_KEY` | 64 hex chars, required in production |
| `CREDENTIALS_ENCRYPTION_OLD_KEYS` | optional, comma list: earlier keys that may still open a secret while the key is changed (payments.md → How gateway secrets are stored). A new key also changes the hash of guests' addresses, so the seat limit per address starts afresh |
| `PAYMENT_ENVIRONMENT` | backoffice and booking: `SANDBOX` (test money) or `PRODUCTION`, the same in both; required in production, default `SANDBOX` elsewhere (D135) |
| `CORS_ALLOWED_ORIGINS` | comma list; in production required, at least one origin, no wildcard, no `null` |
| `TRUST_PROXY` | default `1` |
| `TAX_PROCEDURE`, `REBATE_PROCEDURE` | backoffice; booking and partner need `TAX_PROCEDURE` too from Week 5 (the hold's quote): the client's stored procedures as `dbo.Name` (tax: `dbo.Calculate_Movie_Tax`, after its rates are loaded; development: `npm run db:test-tax-rates`); empty = not connected (tax-engine.md → Client procedures) |
| `UPLOAD_ROOT` | absolute path of the shared folder for public images; **outside** the code directory. Booking reads the logo of its emails there: required with `SMTP_HOST`, read access is enough (D143) |
| `UPLOAD_PRIVATE_ROOT` | backoffice, required (D96): absolute path of the shared folder for private PDFs; the service doesn't start when it is `UPLOAD_ROOT`, inside it or around it |
| `UPLOAD_PUBLIC_BASE` | default `/uploads` |
| `MAX_UPLOAD_MB` | default 5 |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | booking only, for the emails to customers (D143; staff get none, D95). Without `SMTP_HOST` emails are queued and none is sent. With it `SMTP_FROM` is required (an address, or `Name <address>`; the name in the email is the company's), and with `SMTP_USER` also `SMTP_PASSWORD`. Port 587 by default; 465 is encrypted from the start, and on any other port a server with a user must offer STARTTLS. Without a user the emails, tickets included, travel unencrypted unless the server offers it: only for a mail server on the same machine or network |
| `SMTP_REDIRECT_TO` | booking only (D143): every email goes to this address instead of the customer's. Required with `SMTP_HOST` unless `PAYMENT_ENVIRONMENT` is `PRODUCTION`, where it is refused: a test server with a copy of the real database must not write to real customers |
| `PAYMENT_WINDOW_SECONDS`, `PAYMENT_SETTLE_SECONDS` | booking: how long a hold lives once payment starts (1680, D136), and how much earlier the gateway order ends (600; D130). Times that leave no room for an order stop the service at its start. The hold time itself is the tenant setting `HOLD_TTL_SECONDS`, not an environment variable (D115) |
| `IDEMPOTENCY_STALE_SECONDS` | default 300; an IN_PROGRESS idempotency key older than this is reclaimed (api-conventions.md) |
| `HTTP_REQUEST_TIMEOUT_MS`, `DB_REQUEST_TIMEOUT_MS`, `OUTBOUND_TIMEOUT_MS` | defaults 30000 / 30000 / 15000; each ≤ ⅓ of `IDEMPOTENCY_STALE_SECONDS`, and 2 × `DB_POOL_ACQUIRE_MS` + `DB_REQUEST_TIMEOUT_MS` + `OUTBOUND_TIMEOUT_MS` < `IDEMPOTENCY_STALE_SECONDS`, or boot fails (A45). `HTTP_REQUEST_TIMEOUT_MS` is also the request deadline: past it a request starts no new transaction (503 `DEADLINE`) |
| `LOG_LEVEL` | default `info` |
| `API_DOCS_ENABLED` | the API docs page at `<base>/docs` (D85): default `true`, but `false` in production. The page needs no login, so to publish it set `true` and, if it should not be public, restrict `/api/*/docs` at the proxy |

Gateway credentials are **per tenant, in the database, encrypted** — never env vars.

## Capacity (A5.2, A5.8, D59)

- **Connections:** Σ over processes of `DB_POOL_MAX` (plus each process's system pool, which only
  login lookups, platform routes and jobs use) must stay below what SQL Server serves comfortably:
  keep it under about half of `max worker threads` (default 576 on an 8-core box) so the server
  keeps workers for itself and the reporting login. Example: 2 × booking (40) + 1 × partner (40)
  + backoffice, inventory, reporting (15 each) = 165 app connections.
- **In flight:** `MAX_IN_FLIGHT_REQUESTS` ≈ 5–10 × `DB_POOL_MAX`: a request holds a connection
  only while a transaction runs, so more requests than connections can be in flight; past the
  limit they are shed at once instead of queuing until the client gives up and retries.
- **Round trips:** every transaction costs BEGIN + context set + context clear + COMMIT around
  its statements. A staff request reloads its principal in one statement (5 round trips in
  all); `roundTrips.int.test.js` pins the budgets.
- **Thread pool (A5.11):** libuv's pool (default 4 threads) serves file system calls, `crypto`
  and `sharp`. bcrypt runs on its own worker threads (`BCRYPT_THREADS`), and sharp is capped at
  2 concurrent encodes (`sharp.concurrency(2)`, D50). Set `UV_THREADPOOL_SIZE=8` in the
  backoffice service's environment (it handles uploads and document checks), so two encodes
  never starve file reads; it must be set in the environment before the process starts. Other
  services keep the default.
- **Shedding:** 503 `SERVICE_BUSY` with `Retry-After` and `details.reason` `IN_FLIGHT`,
  `DB_POOL`, `DEADLINE`, … (api-conventions.md); the client retries with the same `Idempotency-Key`.
- Pool statistics for the Week 9 load test are read from the load-test harness (SQL Server DMVs),
  not exposed by the services.

## Deployment handover (client deploys)

We deliver: build scripts, `docs/deploy.md` (written in week 9) covering
DB creation (before `create-logins.sql`, which doesn't create it), the DB logins,
`ALTER DATABASE … SET READ_COMMITTED_SNAPSHOT ON` (done by the first migration, which needs
**no other connections to the database** while it runs; see docs/database.md → Database-level
settings), running migrations/seeds, key generation, an IIS + ARR config sample,
the Windows services and folder permissions. Hosting and operations are theirs.

**Must-check for the client's proxy:** it serves only `*.webp` from `UPLOAD_ROOT` (public images)
and nothing from `UPLOAD_PRIVATE_ROOT`. The PDFs there are private (they are downloaded only through
authenticated API routes); since D96 they are no longer under the served folder, so a proxy that serves
all of `UPLOAD_ROOT` exposes none. An installation from before D96 must move
`<UPLOAD_ROOT>/<tenant>/company-document` and `…/movie-certificate` to the same place under
`UPLOAD_PRIVATE_ROOT`. The proxy samples (week 9) and `docs/deploy.md` state this as a required setting.

**Request bodies:** the proxy must buffer them, with a client body timeout. A request takes an
in-flight slot before its body arrives, so without buffering slow senders hold slots;
`MAX_IN_FLIGHT_PER_IP` only limits one address. A proxy that writes `X-Forwarded-For` as
`address:port` (IIS ARR) is fine: the services drop the port (D87).

### Windows services
- One Windows service per API, five in all (the background jobs run inside them, D127), through a service wrapper such
  as NSSM or WinSW (the client's choice). The service runs `node src/server.js`
  in the service's folder, **not** `npm start`: npm puts another process in between, which doesn't pass on
  the stop signal.
- **Stopping:** Windows has no `SIGTERM`; ending the process kills it in the middle of requests. The wrapper
  must stop the service with **Ctrl+C** (Node receives `SIGINT`) and wait more than 15 s before it kills it.
  A killed process loses no committed data, but its open requests fail and clients retry.
- **Files:** Unix file modes do nothing on Windows. Run the services under their own account and give only that
  account (and administrators) access to `.keys`, the `.env` files and `UPLOAD_PRIVATE_ROOT`; IIS gets read
  access to `UPLOAD_ROOT` only.
- **Paths** in `.env` files carry the drive letter and forward slashes: `UPLOAD_ROOT=D:/cbp/uploads`.

### Process lifecycle
Every service boots through `@cbp/common/http/bootService` (config → logger → database pools → app →
database checks → listen → background jobs) and serves through `@cbp/common/http/startServer`:
- `requestTimeout` = `HTTP_REQUEST_TIMEOUT_MS`; `headersTimeout` = the smaller of that and 60 s;
  `keepAliveTimeout` = 65 s, above the 60 s idle timeout of nginx / IIS ARR, so the proxy
  closes idle connections first (no intermittent 502s). Proxy samples (week 9) keep their idle
  timeout under 65 s.
- `SIGTERM` / `SIGINT`: stop accepting connections, let in-flight requests finish, close idle
  keep-alive sockets, wait for the background job that is running, close the DB pool, exit 0; after a 15 s grace period, exit 1. The
  process manager's stop timeout should be longer than 15 s.
- A config that fails validation exits 1 at boot.
