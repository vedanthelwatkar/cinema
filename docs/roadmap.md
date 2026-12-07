# Roadmap — 8 weeks

Tick boxes as work lands. Each item = route + validator + service + tests +
OpenAPI + (where relevant) admin screen.

## Week 1 — foundation
- [x] Monorepo: root `package.json` workspaces, ESLint (incl. no-template-SQL rule) + Prettier, Jest config, `.env.example` per service
- [x] `@cbp/common`: env (Joi), logger, requestId, AppError + errorHandler, validate, pagination, money, time/business-day
- [x] `@cbp/db`: sequelize instance (tedious, UTC), CLS, `withTransaction(ctx)` with SESSION_CONTEXT, migration conventions, queryCounter test helper
- [x] Migrations: DB settings (RCSI), global masters, Tenant, TenantDomain, TenantSetting, User/Role/Permission/RefreshToken, AuditLog, IdempotencyKey
- [x] RLS: predicate function + policy generator helper; integration test proving isolation and fail-closed (integration tests written; **integration pending**: run once SQL Server is available)
- [x] Auth: login, refresh rotation, logout, password reset; lockout; RS256 keys; `authenticate`, `authorize`, `tenantContext`, tenant model hook
- [x] Platform: create tenant (+ seed roles/settings/templates), platform admin seed script (email templates deferred to Week 5, D28)
- [x] Upload pipeline (magic number, sharp variants, safe paths)
- [x] Idempotency middleware + tests
- [x] Admin app skeleton: login, layout, nav by permission, generated API client
- [ ] Confirm with client: screens & fields list (freeze), Q1–Q15 in decisions.md

## Weeks 2–3 — back office
- [x] Generic master router + admin generic master screen (integration tests written; run pending SQL Server)
- [x] Masters: Area, Region, Territory, FilmTerritory, CinemaType, CinemaTier, SalesChannel, PaymentMode, SeatCategory; global master reads + platform edits
- [x] Company (+ GST, contacts, documents with authenticated download), Brand
- [x] Cinema (+ operating hours); UserCinema + `cinemaScope` (D38)
- [ ] Cinema deactivation refused while future published shows exist (needs Show; TODO + `test.todo`)
- [x] Screen, ScreenLayout versions, Seat; layout designer UI (canvas, 1,000 seats measured); publish (D42; integration tests written, **integration pending**)
- [x] Seat blocks, online seat rules, seat status history. **Week 4 follow-up (needs ShowSeat):** refuse a block while bookings exist in its range (409 listing them) and flip affected future ShowSeat rows AVAILABLE ↔ BLOCKED on block/release (TODOs in seatBlocks.service.js, `test.todo` in screens.routes.test.js)
- [ ] Distributor, Person, Movie + all tabs; media uploads
- [x] Users & roles APIs and screens, cinema assignment (D41; integration tests written, **integration pending**)
- [ ] `packages/tax` calculator + unit tests; tax policy CRUD/versioning/publish; simulator; show tax rules; admin tax screens

## Week 4 — scheduling + booking engine
- [ ] Price cards; Show create/edit with overlap check under applock; tax preview
- [ ] Publish show → ShowSeat bulk insert; cancel/unpublish rules
- [ ] Seat blocks × ShowSeat: publish copies active SeatBlocks into ShowSeat as BLOCKED; block/release flips future ShowSeat rows in one UPDATE; block refused (409 with bookings) when a booked seat falls in range (see Week 2–3 note)
- [ ] Copy-paste day, bulk copy (result list)
- [ ] Day/week schedule UI
- [ ] booking-core: availability, seat map query, hold, release, expiry sweeper
- [ ] Concurrency test: 200 parallel holds on one seat → 1 winner
- [ ] Payment adapter (client's gateway), payment create/status, webhook (raw body), applyPaid, reconciliation job
- [ ] Confirm, booking code + QR, seats-lost auto refund
- [ ] **Milestone demo:** end-to-end booking with sandbox payment

## Week 5 — customer app, vouchers, email
- [ ] Tenant resolution by host; branding endpoint
- [ ] Customer sign-up/login/reset (email + password)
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
