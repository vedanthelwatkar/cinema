# Roadmap — 8 weeks

Tick boxes as work lands. Each item = route + validator + service + tests +
OpenAPI + (where relevant) admin screen.

## Where we are (2026-12-11)

- **Calendar:** Week 2 of 8 (start assumed 2026-12-04, handover about 2027-01-28; start date to confirm, Q19).
- **On master:** all of Weeks 1–3: masters, Company/Brand, Cinema, users & roles, screens, layouts and
  designer, seat blocks, movies (D45) and tax (D46), plus the pre-Week-4 review fixes (`week3-closeout`, D47).
  Integration tests (SQL Server, RLS, migrations) run and pass in CI.
- **Audit fixes** (seven pull requests from the 2026-12-08 full audit): admin fixes,
  input validation, DB foundations, auth hardening and the request path are merged (#12–#16); tests, docs and
  clean code (`audit-tests-docs`) and CI/tooling (`audit-ci-tooling`) are in review. Week 4 starts after them.
- **Also on master, not in the original plan:** CI pipeline on every pull request (`.github/CI.md`), the
  generated schema files in `db/`, and the `Makefile` for local runs.
- **Next:** Week 4 — scheduling and the booking engine; the Show-dependent rules left as TODOs
  (cinema and movie deactivation, seat blocks × ShowSeat, show tax charge at closure).
- **Blocked / waiting on the client:** tax rules (Q3 GST rate for ₹105.01–₹117.99 blocks publishing the India
  policy; Q4/Q24 worked examples and rounding for golden tests; Q5 date basis and Q7 tax-free are provisional),
  Q26 film type per state, Q28 share-terms permission, screens & fields freeze, payment gateway sandbox (Q2, needed in Week 4).
- **Pace:** about one week ahead of plan.

## Week 1 — foundation
- [x] Monorepo: root `package.json` workspaces, ESLint (incl. no-template-SQL rule) + Prettier, Jest config, `.env.example` per service
- [x] `@cbp/common`: env (Joi), logger, requestId, AppError + errorHandler, validate, pagination, money, time/business-day
- [x] `@cbp/db`: sequelize instance (tedious, UTC), CLS, `withTransaction(ctx)` with SESSION_CONTEXT, migration conventions, queryCounter test helper
- [x] Migrations: DB settings (RCSI), global masters, Tenant, TenantDomain, TenantSetting, User/Role/Permission/RefreshToken, AuditLog, IdempotencyKey
- [x] RLS: predicate function + policy generator helper; integration test proving isolation and fail-closed (passes in CI against SQL Server)
- [x] Auth: login, refresh rotation, logout, password reset; lockout; RS256 keys; `authenticate`, `authorize`, `tenantContext`, tenant model hook
- [x] Platform: create tenant (+ seed roles/settings/templates), platform admin seed script (email templates deferred to Week 5, D28)
- [x] Upload pipeline (magic number, sharp variants, safe paths)
- [x] Idempotency middleware + tests
- [x] Admin app skeleton: login, layout, nav by permission, generated API client
- [ ] Confirm with client: screens & fields list (freeze), Q1–Q15 in decisions.md

## Weeks 2–3 — back office
- [x] Generic master router + admin generic master screen
- [x] Masters: Area, Region, Territory, FilmTerritory, CinemaType, CinemaTier, SalesChannel, PaymentMode, SeatCategory; global master reads + platform edits
- [x] Company (+ GST, contacts, documents with authenticated download), Brand
- [x] Cinema (+ operating hours); UserCinema + `cinemaScope` (D38)
- [ ] Cinema deactivation refused while future published shows exist (needs Show, Week 4; TODO + `test.todo`). The active-screens part is done (R7).
- [x] Screen, ScreenLayout versions, Seat; layout designer UI (canvas, 1,000 seats measured); publish (D42)
- [x] Seat blocks, online seat rules, seat status history. **Week 4 follow-up (needs ShowSeat):** refuse a block while bookings exist in its range (409 listing them) and flip affected future ShowSeat rows AVAILABLE ↔ BLOCKED on block/release (TODOs in seatBlocks.service.js, `test.todo` in screens.routes.test.js)
- [x] Distributor, Person, Movie + all tabs; media uploads (D45). **Week 4 follow-up (needs Show):** refuse movie deactivation while future shows use it (TODO + `test.todo`); distributor agreement PDF waits for Q27; share-terms permission waits for Q28
- [x] Users & roles APIs and screens, cinema assignment (D41)
- [x] `packages/tax` calculator + unit tests; tax policy CRUD/versioning/publish; simulator; show tax rules; admin tax screens (D46). Golden tests wait for Q4 (`test.todo`); publishing the India policy waits for Q3. **Week 4/close-show follow-up:** ShowTaxCharge at show closure; per-ticket breakup snapshot on BookingSeat

## Week 4 — scheduling + booking engine
- [ ] Price cards; Show create/edit with overlap check under applock; tax preview
- [ ] Publish show → ShowSeat bulk insert; cancel/unpublish rules
- [ ] Show-dependent rules left as TODO + `test.todo` in Weeks 2–3 (A74): cinema deactivation refused while future published shows exist (cinemaMasters.js); movie deactivation refused (409 `IN_USE`) while future non-cancelled shows use it (movieMasters.js); a published layout version applies only to shows created after it (screenLayouts.service.js); seat block release flips future ShowSeat rows BLOCKED → AVAILABLE (seatBlocks.service.js)
- [ ] Seat blocks × ShowSeat: publish copies active SeatBlocks into ShowSeat as BLOCKED; block/release flips future ShowSeat rows in one UPDATE; block refused (409 with bookings) when a booked seat falls in range (see Week 2–3 note)
- [ ] Copy-paste day, bulk copy (result list)
- [ ] Day/week schedule UI
- [ ] booking-core: add `src/index.js` (and `main`) and drop `"empty": true` for it in `.github/coverage-thresholds.json` (A8.8); availability, seat map query, hold, release, expiry sweeper; with the seat map query, a covering index for its Seat columns once the ShowSeat join is known (A51, deferred from PR-3); wrap hold/confirm in `withDeadlockRetry`
- [ ] Concurrency test: 200 parallel holds on one seat → 1 winner
- [ ] Payment adapter (client's gateway), payment create/status, webhook (raw body), applyPaid, reconciliation job
- [ ] Confirm, booking code + QR, seats-lost auto refund
- [ ] **Milestone demo:** end-to-end booking with sandbox payment

## Week 5 — customer app, vouchers, email
- [ ] Tenant resolution by host; branding endpoint
- [ ] Tenant admin APIs (A6.7): TenantDomain add/remove, branding (logo + colours; enable the `tenant-logo` upload entity with `Settings:edit`), TenantSetting edit
- [ ] Customer sign-up/login/reset (email + password); the customer principal loader compares the token's `ver` with `Customer.TokenVersion` (TODO + `test.todo` in `@cbp/common/auth/principal`, A5.11)
- [ ] Web app: home, movie, cinema, seat selection, review, pay, result, confirmation, my bookings, cancel
- [ ] Cancellation policy + refunds (gateway refund + polling job)
- [ ] Vouchers: CRUD, bulk generate, redemption in booking-core under applock
- [ ] Email templates, outbox, worker; confirmation/cancel/refund/reset emails
- [ ] Admin: bookings search/detail/staff cancel

## Week 6 — inventory
- [ ] Categories, product types (behaviour flags), UOM + conversions, brands
- [ ] Products + variants + media + allergens + nutrition; combos
- [ ] Recipes (versions, yield, variant portions, packaging)
- [ ] Stores, locations, suppliers; cinema menu & pricing
- [ ] PO, GRN (+approve → ledger), purchase returns
- [ ] StockLedger + StockBalance with conditional updates; transfers; adjustments/wastage; counts
- [ ] POS sale + void APIs with recipe deduction
- [ ] Admin inventory screens

## Week 7 — partner + reporting
- [ ] Partner + key management (admin), signing middleware, IP allow-list, per-key limits, request log
- [ ] Partner endpoints (generic v1), POS-only endpoints (confirm offline payment, ticket, check-in)
- [ ] BMS/District adapters if their docs are available
- [ ] `rpt` views + reporting login; report endpoints + CSV export
- [ ] Reporting runs on `cbp_reporting`; any cross-tenant report job uses `withSystemContext`, so the service needs `DB_SYSTEM_USER` like the others (D51; boot check `assertDatabase`)
- [ ] Close-show job + show tax charge

## Week 8 — hardening & handover
- [ ] Load test (k6 or autocannon) against the agreed target: browse, seat map, hold, confirm; record results
- [ ] Query plan review for hot paths and reports; add missing indexes
- [ ] Orphaned-upload cleanup job (D33)
- [ ] Security pass: reviewer agents, `npm audit`, cross-tenant test sweep, headers, CORS, rate limits
- [ ] OpenAPI complete for all services; partner signing examples
- [ ] `docs/deploy.md`: DB setup, logins, migrations, keys, proxy configs (IIS + nginx), process manager, backups note
- [ ] Seed/demo data script for client testing
- [ ] Handover; client testing begins; bug-fix loop
- [ ] Deferred from the pre-Week-4 review (2026-12-08): verify `create-logins.sql` grants least privilege on a fresh server (R12; EXECUTE narrowed, `cbp_system`, append-only triggers done in PR-3); check query plans for the R18 casts on the client's server; fewer round-trips in user/role writes (R20); document file checks before the Company lock (R21). Done in the audit PRs: R16 (TenantKey FKs), R18 casts + collation check, R19, the movie reactivation lock order (A4.19) and `withDeadlockRetry` (A34)
