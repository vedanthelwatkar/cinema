# Roadmap — Phase 1 (scope v2)

Tick boxes as work lands. Each item = route + validator + service + tests +
OpenAPI + (where relevant) admin screen. Scope: [scope.md](scope.md) (v2, D73). Work runs as a topic
queue with a daily review (D78); the sections below are in build order.

## Where we are (2026-12-26)

- **On master:** the foundation, the back office (masters, company/brand, cinema, users & roles, screens,
  layouts and designer, seat blocks and rules, movies, tax engine), the audit fixes (#12–#18), all of the
  scope v2 alignment (#19–#26) and the review fixes (#27, D87). Integration tests (SQL Server, RLS,
  migrations) run in CI.
- **Scope v2 (15 Dec):** Phase 1 is the admin application and the booking engine/partner API. Tax and rebate
  run through the client's stored procedures (D75, D76).
- **Next:** the missing screens and features (Week 7) and the partner API (Week 8). Holds, the seat map, confirm, payments and the webhook are built (D118–D139). Every channel sells at one price (Q33, D125); dynamic pricing
  comes later and only changes how the price of a seat is found, not the engine (D114).
- **Waiting on the client:** Q23 blocks and new layouts, Q49–Q57 tax rates and rules, Q32 rebate,
  Q36 timeline, Q38 show states (to be discussed),
  Q44 whether the closing time also stops the box office, Q60 what is printed on the ticket, Q9 how much the convenience fee is and whether per ticket or per booking, Q11 the distributor share, Q58 show swapping (to be discussed).

## Week plan (provisional)

Estimated dates, counted from an assumed start on 4 Dec 2026 (Q19). **The client hasn't confirmed them**: Q36
(timeline and handover date) is open. Work still runs topic by topic with a daily review (D78), so a topic
that finishes early or waits for an answer moves the ones after it.

| Week | Dates | Topic | Needs first | Status |
| --- | --- | --- | --- | --- |
| 1 | 4–10 Dec 2026 | Foundation; back office: masters, company, cinema, screens, layouts, movies, tax engine | — | done, except the client's screens & fields freeze |
| 2 | 11–17 Dec | Audit fixes finished (#12–#18) | — | done |
| 3 | 18–24 Dec | Scope v2 alignment, whole-codebase review fixes | — | done |
| 4 | 25–31 Dec | Show creation & schedule | Q38 | done (24 Dec) |
| 5 | 1–7 Jan 2027 | Booking engine: availability, holds, pricing | Q33 | done (24 Dec) |
| 6 | 8–14 Jan | Booking engine: payment, confirm; milestone demo | Q2 | done (26 Dec) |
| 7 | 15–21 Jan | Screens and features still missing (D138) | Q9, Q60 for the GST invoice | started 26 Dec (part 1: D140) |
| 8 | 22–28 Jan | Partner API & documentation | Q10 for the BMS/District adapters | not started |
| 9 | 29 Jan–4 Feb | Testing, hardening & handover | Q36 | not started |

## Built — foundation
- [x] Monorepo: root `package.json` workspaces, ESLint (incl. no-template-SQL rule) + Prettier, Jest config, `.env.example` per service
- [x] `@cbp/common`: env (Joi), logger, requestId, AppError + errorHandler, validate, pagination, money, time/business-day
- [x] `@cbp/db`: sequelize instance (tedious, UTC), CLS, `withTransaction(ctx)` with SESSION_CONTEXT, migration conventions, queryCounter test helper
- [x] Migrations: DB settings (RCSI), global masters, Tenant, TenantDomain, TenantSetting, User/Role/Permission/RefreshToken, AuditLog, IdempotencyKey
- [x] RLS: predicate function + policy generator helper; integration test proving isolation and fail-closed (passes in CI against SQL Server)
- [x] Auth: login, refresh rotation, logout, passwords set by an admin and changed by their owner (D95, closes review finding F3); lockout; RS256 keys; `authenticate`, `authorize`, `tenantContext`, tenant model hook
- [x] Platform: create tenant (+ seed roles/settings/templates), platform admin seed script (email templates deferred to Week 5, D28)
- [x] Upload pipeline (magic number, sharp variants, safe paths)
- [x] Idempotency middleware + tests
- [x] Admin app skeleton: login, layout, nav by permission, generated API client
- [ ] Confirm with client: screens & fields list (freeze), Q1–Q15 in decisions.md

## Built — back office
- [x] Generic master router + admin generic master screen
- [x] Masters: Area, Region, Territory, FilmTerritory, CinemaType, CinemaTier, SalesChannel, PaymentMode, SeatCategory; global master reads + platform edits
- [x] Company (+ GST, contacts, documents with authenticated download), Brand
- [x] Cinema (+ operating hours); UserCinema + `cinemaScope` (D38)
- [x] Cinema deactivation refused while future shows exist, like the active-screens part (R7)
- [x] Screen, ScreenLayout versions, Seat; layout designer UI (canvas, 1,000 seats measured); publish (D42)
- [x] Seat blocks, online seat rules, seat status history. **Week 4 follow-up (needs ShowSeat):** refuse a block while bookings exist in its range (409 listing them) and update the block state of affected open shows' ShowSeat rows on block/release (D90) (TODOs in seatBlocks.service.js, `test.todo` in screens.routes.test.js)
- [x] Distributor, Person, Movie + all tabs; media uploads (D45). Deactivation refused while future shows use the film; distributor agreement PDF waits for Q27; share-terms permission waits for Q28
- [x] Users & roles APIs and screens, cinema assignment (D41)
- [x] `packages/tax` calculator + unit tests; tax policy CRUD/versioning/publish; simulator; show tax rules; admin tax screens (D46). Golden tests wait for Q4 (`test.todo`); publishing the India policy waits for Q3. **Week 4/close-show follow-up:** ShowTaxCharge at show closure; per-ticket breakup snapshot on BookingSeat

## Scope v2 alignment (before show creation)
- [x] Docs: scope, roadmap and decisions on v2 (D73–D80, Q30–Q38); v2 PDF under `docs/reference/scope/`
- [x] Masters: payment gateway, bank, cinema rating (seed A+, B+, C+, C), projection type (DCI / non-DCI), film industry; Cinema.CinemaRatingId, Screen.ProjectionTypeId, Movie.FilmIndustryId; seed cinema tiers Tier 1–4 for new tenants
- [x] Screen categories: seat icon image stored in the DB with ETag (D80), show-online flag
- [x] Layout versions with effective start and end dates (D81) (no overlap per screen; past ranges locked; a show picks its version by date); revisit Q23
- [x] Wheelchair and companion on any category: already met by `SeatType`, which is independent of the category (D82)
- [x] Seat rules (D83): block online only / block POS only per cinema, screen, category or seat; house-seat release rules by minutes, day of week and date range; cinema setting to show broken seats to customers (broken seats are seat blocks with reason BROKEN and from/to dates); every change audited. Applying them to ShowSeat comes with show save
- [x] Film: censor certificate upload (private document, D84)
- [x] Film: rebate tab (state-wise) with the Yes/No past-bookings prompt calling the rebate procedure (stub until Q32)
- [x] `ClientProcedures` adapter (procedure names from env, bind-only calls, fake procedures in the integration DB) and `TaxProvider` seam (client procedure; the in-house engine is frozen, D75, D105); the client's `Calculate_Movie_Tax` and its rate table connected (D104)
- [x] Review fixes (D87): session grace and per-IP limits, layout take-back, block and seat rules, bulk release, admin app edit safety, restore check of the schema backup
- [x] API docs published as a URL per service, with request/response examples and a draft partner guide (D85)

## Before show creation: review fixes (D88–D94)
- [x] Seat block times stored in UTC whatever the server's time zone; time-sensitive integration tests also run under Asia/Kolkata
- [x] Layout designer keeps saved seat labels; explicit Renumber; changed labels listed before publishing
- [x] Login throttle counts parallel attempts from one address; idempotency fallback safe for streamed answers
- [x] Every table is global by name or tenant-owned (integration test); CI collation; merged migrations can't be edited
- [x] Tenant-wide user needed for rebates and a cinema's company, GSTIN, state, time zone and day start
- [x] Design: ShowSeat sale and block state (D90), one lock per screen (D91), blocks across layout versions (D92, proposed, Q23), show row lock (D93), one show state, one moment for ShowSeat, prices (D94)

- [x] Second review (D96, D97): refused saves always show why, exact label changes and Undo in the designer, login 429, films changed by head office only, private folder for PDFs, masked personal data, audited downloads; the design below corrected before its first migration

## Show creation & schedule
- [x] Fixes from the review before Week 4 (D105): one rule for the layout version of a date, one cinema clock, shared tax rules for tickets, company-wide lists, shared money inputs, startup and database-outage behaviour
- [x] Groundwork: show tables (migration `202612301000-shows`), business date + time → UTC (D97)
- [x] React lint rules, with the schedule screens (Oxlint, D112)
- [x] Tax check of every price when a show opens or an open show's price changes (D105)
- [x] **Screen lock in every week 3 service that needs it (D91):** seat block create, single release and bulk release, layout publish, layout take-back, screen deactivation
- [x] Take off sale, close and cancel a show (with quota and house-seat clean-up, D97)
- [x] Back-office worker process (`services/backoffice/src/worker.js`) with the show closing job and the house-seat job
- [x] Time zone and business-day start locked while a cinema has future shows (D89, race rule D105)
- [x] Show add/edit: one language from the film's allowed languages; 3D only when screen and film allow it; sound, censor, interval, credits copied from the film and editable per show; overlap check on real times under the screen lock, which seat blocks and layout publish/take-back take too (D91)
- [x] Price per seat category + 3D column on the show; PriceHistory on every change (D77); the tax check is its own item above
- [x] Sales channels per show; special show / paid preview flags
- [x] Copying to a screen with different categories leaves prices blank; the show cannot open until priced (Q38)
- [x] Open show → ShowSeat bulk insert (D90, D94), applying seat rules, house seats and broken seats
- [x] Copy/paste a show, copy previous/next day, bulk copy (result list): API
- [x] Schedule screens: day and week view by screen, show form, sales actions, copying
- [x] Show-dependent rules (A74): layout version by show date; seat blocks carried over on publish (D92); seat block create/release updates open shows' block state; block refused (409) when a booked seat falls in range
- [x] House-seat auto-release job (minutes before show, by rule), in the back-office worker

## Booking engine (after Q33)
Open findings of the first review (`docs/reviews/2026-12-22-review.md`) to settle in the design **before** the code:
- [x] (design, D113–D117) D6: captured money always ends as a booking or a full refund, never neither
- [x] (design, D113–D117) D7: the grace period really protects a customer who is paying
- [x] (design, D113–D117) D8: refunds can't be lost or paid twice
- [x] (design, D113–D117) D9: the booking and payment tables match the flow
- [x] (design, D113–D117) D10: "correct past bookings" runs in batches, not in one huge transaction
- [x] (design, D114) D11: the client's tax procedure isn't called while seats are locked (Q31)
- [x] F5: the tax adapter also returns the taxable base, so a booking line can store it
- [x] F11: the idempotency SQL sends its values as parameters; all booking SQL is written that way from the start
- [x] Tables (migration `202612301040-booking-tables`): guest session, partner, hold, hold seats, hold quota, booking, booking seats; foreign keys of `ShowSeat`; hold time only from the tenant setting (D115)
- [x] Guest session as a principal (D113, D120): token with its own type check, `tenantContext` and `principalKeyOf` in `@cbp/common`, `guest:%` in the CHECK of
  `IdempotencyKey`; the same places for the partner key come with the partner API
- [x] From the Week 4 reviews (D111): cancelling and taking off sale look at the bookings, not only at `ShowSeat`, and a show that ever had a booking keeps its seats and layout version; a hold checks again that its channel may sell the film, and no channel sells a show that is over; `SeatHold` names its channel by `SalesChannelId`, like the quotas; foreign keys for `ShowSeat.HoldId` and `BookingId`
- [x] From the design reviews: `closeShows` skips shows a buyer has locked (`XLOCK` beside `READPAST`; today it waits for them); cancelling a show keeps its layout version until the
  bookings were looked at, and needs `Bookings:edit` to cancel bookings; the tax lookup of a show in fewer queries, with the show's own business date
- [x] Release changes the hold first and only while it is ACTIVE; online quota given back once (D97)
- [x] booking-core: seat map (layout and status, broken seats per setting), quote and hold, release, expiry sweeper in the booking worker (D119)
- [x] Booking routes: guest sessions, show list with free seats, seat map with `ETag`, hold and release with an `Idempotency-Key` (a hold through the real idempotency code, with a re-quote and a replay, is tested) (D120)
- [ ] Measure whether the seat map needs a covering `Seat` index (A51), with the load test: 500 buyers of one 200-seat show, 20,000 seat checks (D125)
- [x] Concurrency test: 200 parallel holds on one seat → 1 winner
- [x] Payment adapter for Cashfree, checked against its sandbox (D130)
- [x] Payment tables: gateway accounts, payments, webhook events, refunds, with the rules held by the database (D132)
- [x] `settle`: what the gateway says becomes a ticket or a refund that is due (D133)
- [x] Payment accounts in the back office: each company's Cashfree account, the key sealed (D135)
- [x] Starting a payment, its state, and the jobs that check payments and send refunds; a refund only when a payment got no ticket (D107, D136)
- [x] Webhook of the gateway (raw body), its events in the job, and the clean-up of events after 90 days (D137)
- [ ] With the load tests (Week 9): `IX_Payment_NextCheckAtUtc` and `IX_Refund_NextAttemptAtUtc` don't hold the account, which the jobs filter by; measure it with a backlog
- [x] Refunds for staff (`Refunds:edit`): the list of failed ones and of payments that need attention, "try again", "settled outside" with a reference (D141)
- [x] Contact details of holds that never became a booking are blanked after 30 days, unless their money is still open (Q39, D140)
- [x] Confirm, booking code + QR, the guest's ticket; tax breakup per booking line exactly as the procedure returned it (D131)
- [x] Automatic refund when the seats are lost: stored as due by `settle` (D133), sent by its job (D136)
- [x] Background jobs run inside the booking and back-office services, no separate worker programs (D127)
- [x] A gateway order ends before the show does, or a buyer in the last minutes pays only to be refunded (D126, D136)
- [x] `endOwnHold` looks at the payment itself, and a longer hold at payment start changes `SeatHold` and `ShowSeat` in one transaction (D122, D136)
- [ ] For payment and confirm, from the review after Week 5 (D122): `BookingSeat` inserts use `LOOP JOIN, MAXDOP 1`; the webhook finds a suspended company too (done, D137)
  (not by its web address); customers' contact details are never logged; decide what cancelling a show does to checked-in bookings; test cancelling a show against a confirm
- [x] Limits on held seats that hold when requests arrive together, and a time limit per session (D123)
- [x] The client's answers: 10-minute holds that can be made longer, 3D as an extra, usual trailer minutes per cinema, films changed by everybody with the right (D124)
- [x] The client's second answers (D125, D126): booking closes before or after the start as a setting, the limit of seats per booking for online only
- [ ] Order of the work (D123): a fake gateway for the tests → confirm without a gateway → payment tables (after Q60, Q9) → `settle` → payment start and jobs → webhook last → the real gateway (`secretBox` is ready, D128)
- [x] Booking emails (D129, D143): confirmation, cancellation and returned payment; templates, the outbox and its jobs; each company switches each kind on or off
- [ ] Booking messages by WhatsApp and SMS, when a provider account and approved templates exist (D129)
- [x] Two GSTINs of one company in a state (D134, D144)
- [ ] GST invoice made by this system, online and offline; its number is given after the booking is stored (D134)
- [x] Vouchers (D129, D142), right after payments: create, make many at once, use one in a booking under a lock; the payment tables have a place for the discount from the start
- [x] Search a ticket by mobile and show at the box office: a paid guest who loses the page has no message in Phase 1 (Q59, D141)
- [x] **Milestone:** end-to-end booking with sandbox payment, over the API (D139); the demo for the client follows with a website or the POS

## Screens and features still missing (Week 7, D138)
Needed before the full test and before a customer website. The details of some stand above under "Booking engine"; tick
both places.
- [x] Bookings screen: search by mobile and show, a booking's details; for staff, failed refunds and payments that need attention (D141)
- [x] Vouchers: engine and screen (D129, D142)
- [ ] Before vouchers go live: the accountant's answer about GST (Q62)
- [x] Booking emails: templates, queue and sender, on/off per company and kind, preview (D143); a real mail server is still to be named by the client
- [x] Settings screen: the company's settings (D140)
- [x] Two GSTINs of one company in a state (D134, D144)
- [ ] GST invoice (D134)
- [ ] Dashboard home: today's shows, seats sold, what needs attention
- [x] Contact details of unfinished holds blanked after 30 days (Q39, D140)
- [x] Menu entries without a page are hidden until the page exists (D140)

## Partner API & documentation
- [ ] Partner + key management (admin), signing middleware, IP allow-list, per-key limits, request log
- [ ] Partner endpoints (generic v1) for BookMyShow / District / POS; POS-only endpoints (vouchers at the box office (D142), confirm offline payment, ticket, check-in, cancel a box office, website or app booking, D107)
- [ ] BMS/District adapters if their docs are available (Q10)
- [ ] Partner guide: final version once the endpoints are live (the draft with signing examples is published, D85)

## Testing, hardening & handover (Week 9)
- [ ] From the third outside review, before going live (platform admins, `/health/ready`, the rebate question and an outage at page load are done, D128): a blocked seat that disappears in a new layout without going back on sale; publishing a layout
  names the shows that keep the old one; opening a show compares age rating and length with the film; a seat rule whose label disappears is asked about; migrations compared at start, last success
  of each job; log files; how long holds are kept (Q39); Node 24 before the load test
- [ ] On a server with a public address: Cashfree delivers its own webhook, and a payment that succeeds after its order's time (does Cashfree show it as paid before it sends the money back? Then a ticket could go out for it)
- [ ] Load test (k6 or autocannon) against the agreed target: browse (the show list counts free seats live from `ShowSeat`), seat map, hold, confirm; record results
- [ ] End-to-end test in a real browser (Playwright, with the Edge or Chrome already installed) against the running services, with a demo company:
  masters, screens and layouts, movies, schedule (add, price, open, block seats, copy, close, cancel), then holding, paying for and confirming a booking
- [ ] Query plan review for hot paths and reports; add missing indexes
- [ ] Orphaned-upload cleanup job (D33)
- [ ] Security pass: reviewer agents, `npm audit`, cross-tenant test sweep, headers, CORS, rate limits
- [ ] OpenAPI complete for all services; partner signing examples
- [ ] `docs/deploy.md`: DB setup, logins, migrations, keys, IIS + ARR config, Windows services, folder permissions, backups note
- [x] Back-office worker deletes `ShowSeat` rows 90 days after the show (D105)
- [ ] Seed/demo data script for client testing
- [ ] Handover; client testing begins; bug-fix loop
- [ ] Deferred from the pre-Week-4 review (2026-12-08): verify `create-logins.sql` grants least privilege on a fresh server (R12; EXECUTE narrowed, `cbp_system`, append-only triggers done in PR-3); check query plans for the R18 casts on the client's server; fewer round-trips in user/role writes (R20); document file checks before the Company lock (R21). Done in the audit PRs: R16 (TenantKey FKs), R18 casts + collation check, R19, the movie reactivation lock order (A4.19) and `withDeadlockRetry` (A34)

## Planned after Phase 1 (parked, D73/D79)
Kept for when the client schedules them; no work in Phase 1.

### Customer website, branding
- [ ] Tenant resolution by host; branding endpoint
- [ ] Tenant admin APIs (A6.7): TenantDomain add/remove, branding (logo + colours; enable the `tenant-logo` upload entity with `Settings:edit`); the settings are done (D140)
- [ ] Customer sign-up/login/reset (email + password); the customer principal loader compares the token's `ver` with `Customer.TokenVersion` (TODO + `test.todo` in `@cbp/common/auth/principal`, A5.11)
- [ ] Web app: home, movie, cinema, seat selection, review, pay, result, confirmation, my bookings (no cancelling, D107)
- [ ] Admin: bookings search/detail/staff cancel

### Inventory
- [ ] Categories, product types (behaviour flags), UOM + conversions, brands
- [ ] Products + variants + media + allergens + nutrition; combos
- [ ] Recipes (versions, yield, variant portions, packaging)
- [ ] Stores, locations, suppliers; cinema menu & pricing
- [ ] PO, GRN (+approve → ledger), purchase returns
- [ ] StockLedger + StockBalance with conditional updates; transfers; adjustments/wastage; counts
- [ ] POS sale + void APIs with recipe deduction
- [ ] Admin inventory screens

### Reporting and show closure
- [ ] `rpt` views + reporting login; report endpoints + CSV export
- [ ] Reporting runs on `cbp_reporting`; any cross-tenant report job uses `withSystemContext`, so the service needs `DB_SYSTEM_USER` like the others (D51; boot check `assertDatabase`)
- [ ] Close-show job + show tax charge

### Superseded in the old Week 4 plan
- Price cards (replaced by per-show category prices, D77)
