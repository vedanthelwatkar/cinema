# Booking engine

**Status:** the design is settled for Week 5 (D113–D117); the seat tables (Week 4), holds, release, expiry and the seat map (D119), the website's routes with guest sessions (D120), cancelling a show with its bookings (D121), confirm (D131), paying with its jobs (D136) and the gateway's webhook (D137) exist.

Lives in `packages/booking-core` (logic) and `services/booking` (HTTP + background jobs).
`services/partner` calls the same `booking-core` functions.

**Guarantee:** a seat for a show can be sold to at most one confirmed booking,
across every channel (web, POS, BookMyShow, District), every process and every
retry. The database enforces this, not the application.

## Seat state: `ShowSeat` (D90)

Two independent things are stored per seat, and a seat can be sold only when both allow it:

- **Sale state** (`Status`): AVAILABLE, HELD or BOOKED. Only hold, confirm, release, expiry and
  cancel change it.
- **Block state**: may the seat be offered at all? Only opening a show, seat blocks and the
  house-seat job change it. Nothing that changes the sale state touches it, so a seat that breaks
  while it is held or booked is still blocked when the hold ends or the booking is cancelled.

```sql
CREATE TABLE ShowSeat (
  ShowId            INT          NOT NULL,
  SeatId            BIGINT       NOT NULL,
  TenantId          INT          NOT NULL,
  SeatCategoryId    INT          NOT NULL,
  -- sale state
  Status            VARCHAR(12)  NOT NULL,  -- AVAILABLE | HELD | BOOKED
  HoldId            BIGINT       NULL,
  HoldExpiresAtUtc  DATETIME2(3) NULL,
  BookingId         BIGINT       NULL,
  -- block state
  BlockedOnline     BIT          NOT NULL,  -- by a rule: not on the web app or partner channels
  BlockedPos        BIT          NOT NULL,  -- by a rule: not at the box office
  SeatBlockId       BIGINT       NULL,      -- the seat block covering it: sold on no side
  BlockReason       VARCHAR(20)  NULL,      -- BROKEN | HOUSE | VIP, that block's reason
  UpdatedAtUtc      DATETIME2(3) NOT NULL,
  CONSTRAINT PK_ShowSeat PRIMARY KEY CLUSTERED (ShowId, SeatId),
  CONSTRAINT CK_ShowSeat_Status CHECK (Status IN ('AVAILABLE','HELD','BOOKED')),
  CONSTRAINT CK_ShowSeat_Sale CHECK (
     (Status = 'HELD'      AND HoldId IS NOT NULL AND HoldExpiresAtUtc IS NOT NULL AND BookingId IS NULL) OR
     (Status = 'BOOKED'    AND BookingId IS NOT NULL AND HoldId IS NULL AND HoldExpiresAtUtc IS NULL) OR
     (Status = 'AVAILABLE' AND HoldId IS NULL AND HoldExpiresAtUtc IS NULL AND BookingId IS NULL)),
  CONSTRAINT CK_ShowSeat_Block CHECK (
     (SeatBlockId IS NULL AND BlockReason IS NULL) OR
     (SeatBlockId IS NOT NULL AND BlockReason IS NOT NULL AND BlockReason IN ('BROKEN','HOUSE','VIP')))
);
ALTER TABLE ShowSeat SET (LOCK_ESCALATION = DISABLE);
CREATE INDEX IX_ShowSeat_SeatBlock ON ShowSeat (TenantId, SeatBlockId) WHERE SeatBlockId IS NOT NULL;
CREATE INDEX IX_ShowSeat_Seat ON ShowSeat (TenantId, SeatId);
```

Three details that are easy to lose (D97):

- **`BlockReason IS NOT NULL` is needed.** `NULL IN (…)` is "unknown", and a CHECK lets unknown pass.
- **No lock escalation.** SQL Server may swap about 5,000 row locks in one statement for a lock on the
  whole table; blocking 100 seats across 70 shows is 7,000 rows, and every cinema's sales would
  wait. Every statement also names its shows, so it only touches the rows it means.
- **`IX_ShowSeat_Seat` serves the foreign key to `Seat`:** saving a layout draft deletes the draft's
  seats, and each delete looks here for a row that uses the seat. There is no index on `HoldId`,
  `BookingId` or `HoldExpiresAtUtc`: **every query passes `ShowId`** (a hold and a booking belong to
  one show) and uses the clustered key. The expiry sweeper starts from `SeatHold`, not from here.

Foreign keys are composite with `TenantId`, like everywhere else (D20). `HoldId` and `BookingId` get theirs with the booking tables, as
`(TenantId, ShowId, HoldId)` and `(TenantId, ShowId, BookingId)`: a seat can only point at a hold or booking of its own show. Holds aren't deleted in
Phase 1; a purge of old ones that never became a booking and never had a payment can come later (Q39). Their contact details are blanked after 30 days (payments.md, D140).

- **One moment of creation:** the rows are written when a show is **opened** (DRAFT → OPEN,
  backoffice.md → Scheduling), in that transaction, with a single `INSERT … SELECT` over the seats
  of the layout version for the show's business date. A draft show has no rows. "Published" in
  older text means opened.
- **How long the rows stay (D105):** they are needed while the show can sell, be cancelled or be refunded. After that
  `BookingSeat` holds who sat where. A back-office job deletes the rows of shows that ended more than 90 days ago, in small batches.
  Without that the table grows by an estimated 55 GB a year at 300 cinemas.
- Publishing another layout later does not affect open shows (they point at their version).
- Seat-map read = one query on the clustered key: `WHERE TenantId = @t AND ShowId = @showId`.
  Seats whose hold has expired are reported as AVAILABLE even before the
  sweeper runs (`CASE WHEN Status='HELD' AND HoldExpiresAtUtc < SYSUTCDATETIME() THEN 'AVAILABLE' …`).
  A blocked seat is reported as unavailable, or as broken when `BlockReason = 'BROKEN'` and
  `Cinema.ShowBrokenSeatsOnline` is on. Staff always see the reason.

### Block state: who writes it
- **Opening the show** copies the rules into `BlockedOnline` / `BlockedPos` and the covering seat
  block into `SeatBlockId` / `BlockReason`. A rule or category changed later applies to shows opened
  after it.
- **A block covers a show** when it is unreleased, belongs to a seat of the show's layout version and
  its range overlaps `[StartsAtUtc, EndsAtUtc)`. Two blocks in a row can both cover one show. The row
  stores one of them: BROKEN before HOUSE before VIP, then the lowest id.
- **Creating a block** updates the seats of every show it covers that is OPEN and not over, or CLOSED before its
  start (its ticket holders still come), in one UPDATE.
  A BOOKED seat refuses the whole block (409 listing the bookings). A seat somebody is holding at
  that moment is blocked but the hold may still finish, because the customer may already have
  paid; the response lists those seats so staff can check them.
- **Not beside a booking, checked by the update itself:** the block's UPDATE runs first and returns
  (`OUTPUT`) the sale state of every row it touched; if one is BOOKED, everything rolls back and the 409
  is built. A check before the update can miss a booking made in between.
- **Releasing a block** never just clears the seat. For the rows with that `SeatBlockId` **in those same
  shows**, one UPDATE stores the next block that still covers the show, or NULL when
  there is none. Past shows keep what they had: they are history, and there can be a year of them.
- **A seat can be under several blocks at once** as long as the reasons differ (built, D96): a house seat
  that breaks gets a BROKEN block beside its HOUSE block, and stays unsold when the house seats are released.
- **House seats:** at a show's release time (`HouseSeatReleaseRule`, earliest matching rule) the job takes
  the screen lock, stamps `Show.HouseSeatsReleasedAtUtc`, and in the same transaction recalculates the
  seats stored as HOUSE exactly as a release does: the next block that covers the show, or NULL. It
  never just clears them: the row stores one block, and a VIP block may lie behind the HOUSE one.
  Once stamped, HOUSE blocks don't cover that show, so a later recalculation can't take the seats
  back. BROKEN and VIP stay.

### Which "sold online" setting wins
**Every one of them must allow it; the strictest wins and none re-opens what another closed.**

| Setting | Question it answers | Checked |
| --- | --- | --- |
| `SalesChannel` | is the channel active, and does it sell tickets (`TICKETING` in `AllowedModules`)? | when it is opened on the show, and at hold |
| `MovieSalesChannel` | may this film be sold on this channel? | when the show is saved, and at hold |
| `ShowSalesChannel` | is this show open on this channel? | at hold |
| `SeatCategory.ShowOnline` | is this category offered online at all? | copied into `BlockedOnline` when the show opens |
| `SeatChannelRule` | is this cinema, screen, category or seat closed online, or at the box office? | copied into `BlockedOnline` / `BlockedPos` when the show opens |
| `OnlineSeatRule` | from when, or how many, on this one online channel? | copied into `ShowOnlineQuota` when the show opens; read at hold |

A seat block sits above all of them: a blocked seat is sold on no channel. The box office ignores
the online settings (`ShowOnline`, `BlockedOnline`, `OnlineSeatRule`).

`OnlineSeatRule` by minutes: the category opens on that channel that many minutes before the start
(our reading, Q42). By percentage it needs a counter that is safe under load, never a count in
JS. **Both kinds are fixed when the show opens** (D97), in one row per channel and category:
`ShowOnlineQuota (ShowId, SalesChannelId, SeatCategoryId, OpensAtUtc, LimitSeats, UsedSeats)`, with the
limit rounded down (the percentage is of **all** seats of the category in the show's layout, blocked ones included, so the
limit doesn't depend on what is broken that day; D105); a rule changed later applies to shows opened after it, like the other rules.

- **Which rows count:** after the show is locked, the hold reads the quota rows of its channel and categories (they are fixed while the show is on sale). No row →
  no rule. `OpensAtUtc` in the future → 409. `LimitSeats` NULL → nothing to count: no UPDATE and no `SeatHoldQuota` row, so buyers don't queue for a row that
  limits nothing. Only rows with a limit are updated, and each must update exactly 1 row.
- **Taking:** one conditional UPDATE **inside the hold's transaction**, before the seats are claimed
  (`UsedSeats = UsedSeats + @n … WHERE TenantId = @t AND ShowId = @showId AND … AND (OpensAtUtc IS NULL OR OpensAtUtc <= SYSUTCDATETIME())
  AND (LimitSeats IS NULL OR UsedSeats + @n <= LimitSeats)`). 0 rows where a quota row exists is 409
  `SEATS_UNAVAILABLE`, and a hold that fails on its seats rolls the count back with it. Several
  categories are updated in `SeatCategoryId` order.
- **Giving back:** the hold stores how many places it took per category (`SeatHoldQuota`: HoldId,
  SalesChannelId, SeatCategoryId, Seats). Whoever ends the hold gives back **that number, once**, in the same
  transaction that moves the hold out of ACTIVE; never the number of seats it happened to free. If a hold of
  3 expires and somebody else has re-claimed 2 of its seats, the sweeper frees 1 seat and returns 3 places.
- A confirm keeps the places (they are now sold); cancelling the booking gives them back once, with its
  compare-and-set from CONFIRMED.

### Customer seat map: size
The hottest read in the system, so it is small from the start: compact rows (`[id, x, y, categoryIdx]`, a label only where it can't be
worked out from row and number), no layout column repeated per seat, and the status as one letter per seat in the same order. **Both are `ORDER BY SeatId`**, the order of the `ShowSeat` key; the designer's own query
sorts by grid position, and mixing the two would put a status on the wrong chair. The page loads the
layout once and then asks only for the status (Reading availability, below). A 400-seat map is about 10 KB before
compression, which is the reverse proxy's job.

## Who is buying (D113)

`booking-core` never looks at a request. Every call gets a **seller**, built by the service from the signed-in
principal and never from the body:

`{ side: 'ONLINE' | 'POS', salesChannelId, partnerId | guestSessionId | customerId, cinemaIds, holdTtlSeconds }`

`cinemaIds` limits a partner to the cinemas in `PartnerCinema` (`null` = all, only when `Partner.AllCinemas` is on; an empty list = none). It is
checked for holding, confirming, reading and cancelling: a POS key of one cinema must not sell or cancel at another. For guests and customers the
service sets `ctx.cinemaIds = null` itself: undefined means "no cinema", and the tax lookup would refuse every hold.

| Caller | Principal | Side and channel |
| --- | --- | --- |
| BookMyShow, District | partner key (Week 8) | ONLINE, the partner's own channel |
| The client's POS | partner key of type POS | POS, the partner's own channel |
| Our website and app | a **guest session**; a customer once sign-up exists (after Phase 1) | ONLINE, the company's `WEB` channel (`APP` when the app is built) |

- **Guest session:** `POST /api/booking/sessions` on the company's web address stores a `GuestSession` row and returns a
  token (customer key pair, `typ = guest`, 24 h). It is only a way to own a hold, a payment and a booking; name, mobile
  and email are sent with the start of the payment and kept on the **hold** (`SeatHold.CustomerName`, `CustomerMobile`, `CustomerEmail`), because the
  booking may be made by a webhook or a job, with nobody there to ask. Starting again with other details replaces them until the money is captured.
  Sign-up later links sessions to a `Customer`; nothing in the engine changes.
- The token gets its own sign and verify functions (`aud` and `typ` `guest`, 24 h, no `tokenVersion`), so it can never pass as a customer or staff token. It is
  refused on another company's web address and for a company that isn't active. New sessions are limited per IP address, and a daily job deletes sessions that ran out
  and own no hold. How a guest finds the
  ticket after the token has run out is decided with Q59.
- `principalKeyOf` gives `guest:<id>`, so idempotency works for guests too (its CHECK gets `guest:%`).
- The side comes from the channel's `ChannelType`: `OFFLINE` sells as POS, `ONLINE` as online. A partner of type POS must be on an OFFLINE channel and
  every other type on an ONLINE one, checked when the partner is saved: a wrong pair would give BookMyShow the rights of the box office.

## Prices and tax: before any lock (D11, D105, D114)

A hold has two steps, and only the second one holds locks:

1. **Quote** (its own transaction): read the show, the categories of the asked seats and their `ShowPrice` (with the 3D extra
   added when the format is 3D, D124), then ask the client's procedure once per different price (`@cbp/tax/ticket`).
2. **Claim** (below). With the show locked it reads the prices again. Different from the quote → everything rolls back
   and the hold starts again once with a new quote; different again → 409 `PRICE_MISMATCH`. `Show.OpenedAtUtc` is compared as well: a show taken off
   sale, changed and opened again may have the same price and another tax.

**How this fits the idempotency code**, in this order and no other:

```js
const quote = await booking.quote(ctx, seller, input);            // own transaction, ended before the next line
await withDeadlockRetry(() =>                                     // outermost: it refuses to run inside a transaction
  respondIdempotent(req, res, 201, () => booking.claim(ctx, seller, input, quote))); // opens the transaction
// claim THROWS on a changed price, so everything rolls back; the controller helper then quotes and claims once more
```

`quote` throws when a transaction is already open: called inside one it would silently run under the locks. The helper lives in
`booking-core`, so the booking and partner services can't get the order wrong. The `IdempotencyKey` row is the first lock of every such request.

The hold stores per seat the price and the breakup exactly as returned, and confirm copies them. Nothing in `booking-core`
rounds or splits tax. What each seat keeps is listed in tax-engine.md → Snapshot, plus:
- `PricePaise` (gross, the show's price), `RebatePaise`, and **`PayablePaise` = what the customer pays** = the procedure's
  receivable amount: price less rebate, equal to the price without one (F5; Q54 asks the client to confirm).
- `SeatHold.TotalPaise` is the sum of `PayablePaise`. Payments and partners are checked against it.

A total of 0 is refused (422 `ZERO_TOTAL`): only a voucher makes a ticket free, and it is applied to the hold (→ Vouchers).

The rates are those of the day of the quote (Q52). **Q33 (pricing approach) changes only step 1:** whatever rule the client agrees on ends in
one price per seat at quote time; the claim, the stored amounts and the confirm stay as they are.

## Hold

Input: `showId`, `seatIds[]`, the seller, an `Idempotency-Key`. Seat ids are sorted and must be different.

**Quick answers first**, in the quote's transaction (they decide nothing, except the two that can't change):
- the show exists for this tenant and, for partners, in a cinema they may use, and it isn't a draft: else 404;
- the channel sells it (409 `CHANNEL_CLOSED`), so nothing else is told about a show of another channel;
- at most `MAX_SEATS_PER_BOOKING` seats (tenant setting, 10) for customers and partners; the box office has no such limit, only 200 per request, so the answer fits what an `Idempotency-Key` keeps (D126); all of the show's layout version;
- a couple seat is taken with every seat of its `CoupleGroup`: else 422 `COUPLE_SEATS`. The groups and the layout
  version can't change while the show is on sale, so checking them here is safe.

**The claim**, one transaction, retried on a deadlock (`withDeadlockRetry`, outermost). All SQL uses `bind` (F11); the seat ids
travel as one JSON parameter read with `OPENJSON`, never as text in the statement.

```sql
-- 0. The show, with a shared lock kept to the end (D93), and everything staff can change meanwhile.
--    Status is read on purpose: it isn't in the (TenantId, Id) index, so the row itself gets locked.
SELECT sh.Status, sh.StartsAtUtc, sh.EndsAtUtc, … FROM Show sh WITH (HOLDLOCK, ROWLOCK)
 WHERE sh.TenantId = $tenantId AND sh.Id = $showId;
--    then, in new statements: channel rules, booking window, ShowPrice. These are the ones that count.
-- 1. A guest's or customer's own earlier hold for this show ends (Release, step 1). First the UPDATE, which
--    locks the hold; then, in a new statement, look for a live payment: found → ROLLBACK, 409 PAYMENT_IN_PROGRESS.
-- 2. INSERT SeatHold (ACTIVE), SeatHoldSeat (one per seat, with price and tax)
-- 3. online: the quota, one pass in SeatCategoryId order: per category the new places less those of the earlier hold;
--    INSERT SeatHoldQuota with the new number. Two passes (give back, then take) would cross with other buyers.
-- 4. the earlier hold's seats become AVAILABLE (Release, step 3)
-- 5. claim the seats
UPDATE ss
   SET Status = 'HELD', HoldId = $holdId, HoldExpiresAtUtc = $expiresAtUtc, UpdatedAtUtc = SYSUTCDATETIME()
  FROM OPENJSON($seatIds) WITH (SeatId BIGINT '$') x
  JOIN ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
 WHERE ss.TenantId = $tenantId
   AND (ss.Status = 'AVAILABLE' OR (ss.Status = 'HELD' AND ss.HoldExpiresAtUtc < SYSUTCDATETIME()))
   AND ss.SeatBlockId IS NULL
   AND (($online = 1 AND ss.BlockedOnline = 0) OR ($online = 0 AND ss.BlockedPos = 0))
OPTION (LOOP JOIN, MAXDOP 1);
-- 6. rows updated <> seats asked → ROLLBACK, 409 SEATS_UNAVAILABLE
```

**What step 0 checks, for every channel:**

| Check | Online and partners | Box office |
| --- | --- | --- |
| `Status = 'OPEN'` and `EndsAtUtc > now` | 409 `SHOW_NOT_OPEN` | same |
| `BookingOpensAtUtc` reached | 409 `SHOW_NOT_OPEN` | same (Q44) |
| before `StartsAtUtc + BookingClosesMinutes` (negative = before the start, D126) | 409 `SHOW_NOT_OPEN` | not checked: sells until the closing job |
| channel active, of the seller's side (`ChannelType`), sells `TICKETING`, open on the show (`ShowSalesChannel`), film allowed (`MovieSalesChannel`) | 409 `CHANNEL_CLOSED` | same |

The channel rule is the one opening a show uses (`@cbp/common/salesChannels`).

- `$expiresAtUtc` is worked out once by the database and written to the hold and its seats, so the two never differ.
- FORCESEEK on the named key and LOOP JOIN keep the statement on the asked seats only. A scan would briefly lock the whole show's rows, and the other index
  (`IX_ShowSeat_Seat`) would visit every show that ever used the seat.
- **The same for every other UPDATE of `ShowSeat`** (release, sweeper, payment start, confirm, cancel a booking). It has no index on `HoldId` or `BookingId`, so
  `WHERE HoldId = …` alone would read, lock and wait on all seats of the show. Each one starts from the seats in `SeatHoldSeat` (or `BookingSeat`) and joins
  `ShowSeat` by its key with the same hints. The conditions below come on top. Only cancelling a whole show touches all its rows.
  Seats are normally taken in the same order; when two holds still cross, one is the deadlock victim and runs again.
- **The inserts into `SeatHoldSeat` and `SeatHoldQuota` need `OPTION (LOOP JOIN)`** (measured): without it SQL Server checked their foreign key by scanning
  `SeatHold`, waited for the uncommitted holds of every other buyer, and 15 buyers of one seat ended in 14 deadlocks. `BookingSeat` at confirm needs the same.
- The refused seats in the 409 are read after the rollback, for the message only.
- The company changes these settings in the back office (backoffice.md → Settings, D140); a new hold time counts from the next hold.
- **How long a hold lasts** has one source: the partner key's own time, else the tenant setting `HOLD_TTL_SECONDS` (600, the client's answer to Q14; D124). The
  environment variable of that name is gone. Both are kept between 60 and 3600 seconds.
- **One active hold per guest or customer and show**, by a unique index as well. Asking again replaces the first one, **except
  when it has a live payment** (CREATED or PENDING, or one with `CaptureSeenAtUtc` that isn't CAPTURED yet, D128; one that is settled, that FAILED or EXPIRED without money, or that never asked for an order, doesn't count): 409 `PAYMENT_IN_PROGRESS`, because money may be on its way. The buyer can
  release it explicitly and start over; a payment that still arrives is refunded. Partners and the POS serve many
  buyers, so they may have many holds per show. Two first holds of one guest at the same moment meet at the unique index: the one that
  loses runs the claim again and then replaces the other (three times at most, then 503 `SERVICE_BUSY` with `HOLD_IN_PROGRESS`: a 409 would be stored for its key, D128).
- **Quota refused:** an expired hold keeps its places until the sweeper has run. So on a refusal the claim rolls back, ends this show's expired holds in
  short transactions of 500 (the sweeper's steps, until none is left, D122) and tries once more, also when there was none to end: another buyer may just have done it. Only then 409.
- **Hoarding (D123, `hoarding.js`):** a session is free to make, so what counts is seats held **at the same time**, asked from the ACTIVE holds in the database: at most 20 per
  session over all shows (or one full booking where the company allows more than 20 seats, D122), and for guests at most 40 per IP address and show (setting `MAX_HELD_SEATS_PER_ADDRESS`, never less than one full booking, D128; many phones share one address).
  The quote asks for a quick answer. **The claim asks again under two application locks**, one for the session and then one for show + address, taken after the show and before any
  hold: 30 requests sent together would otherwise all read "none held yet" and take the whole show. Only buyers of one session or one address in one show wait for each other, 2 seconds for both locks together, then 503 `SERVICE_BUSY` with `HOLD_IN_PROGRESS` (D128): whoever waits keeps a database connection.
- **For how long:** one session may hold seats of one show for two hold times (20 minutes) in any hour, released and expired holds included (with holds longer than 15 minutes: in any four hold times). The last hold is cut to what is left, and with less than a minute left it is
  409 `HELD_TOO_LONG`. The time of a payment doesn't count; it has its own limits (D115, and two payments per session and show, below). A new session starts again, but only within the limit per address.
- The session stores a keyed hash of the address, never the address. Starting holds is also limited, 20 in 10 min per session.
- A refused hold (409) is a stored answer: trying again needs a new `Idempotency-Key`.
- Response: public hold id, `expiresAtUtc`, per seat label, category, price and breakup, and the total.

### Longer holds (D124)
`extend.js`: ten more minutes for the same seats at the same price, asked for by the hold's owner.

- **How often:** a visitor of the website once per hold, a partner up to `Partner.MaxHoldExtensions` (0–20, 1 unless changed). `SeatHold.ExtensionCount`
  counts them; one more is 409 `EXTENSION_LIMIT`. A visitor also stays within the time one session may hold seats of a show (above): the last minutes are cut to
  what is left, and less than a minute is 409 `HELD_TOO_LONG`.
- **When:** only while the hold runs (409 `HOLD_EXPIRED` after that, also when nobody took the seats), the show is on sale and the channel sells it. Not while a
  payment runs (409 `PAYMENT_IN_PROGRESS`): its time has its own rule (below).
- **How:** one transaction: the shared lock on the show, a visitor's buyer locks (above), the hold's row (`UPDLOCK`, so two requests are counted one after the other), then `SeatHold` and its `ShowSeat`
  rows get the same number of seconds. Fewer seats changed than the hold has → everything rolls back, 409 `HOLD_EXPIRED`.
- **Route:** `POST /api/booking/holds/:holdId/extend` with an `Idempotency-Key`; a repeated request is answered again and not counted. Partners get theirs with the partner API (Week 8).

### Release
Asked for by its owner, or part of a new hold that replaces it. One transaction:

0. The shared lock on the show, as in every path.
1. `UPDATE SeatHold SET Status = 'RELEASED' … WHERE TenantId AND Id AND Status = 'ACTIVE'` (EXPIRED when its time was already over, D128). **0 rows → stop, touch nothing else.**
   The answer is the hold as it is now (CONVERTED, RELEASED, EXPIRED), so a repeat is harmless.
2. Give back its quota places (`SeatHoldQuota`), by the stored number.
3. `UPDATE ShowSeat SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL WHERE TenantId AND ShowId AND HoldId AND Status = 'HELD'`, from the hold's
   `SeatHoldSeat` rows.

**Own holds only:** found by `PublicId`, `TenantId` and the owner (partner, guest session or customer). Anybody else's is 404. RLS separates
companies, not two buyers of one company, so both get a test.

### Expiry sweeper (`releaseExpiredHolds`, every 30 s)
Housekeeping, not correctness: the claim already treats an expired seat as free. Under
`sp_getapplock('job:releaseExpiredHolds')` with no waiting, in batches of 500, one short transaction each, at most 20 a run:

1. `UPDATE TOP (500) SeatHold WITH (READPAST, ROWLOCK) SET Status = 'EXPIRED', EndedAtUtc = now OUTPUT TenantId, ShowId, Id WHERE Status = 'ACTIVE' AND ExpiresAtUtc < now`.
2. Give back their quota places, grouped per quota row.
3. Free their seats, joined on `TenantId`, `ShowId` **and** `HoldId`, only where still `HELD`.

- READPAST skips a hold that a confirm or release has locked, whole; the next run sees it. It is never used on
  `ShowSeat`: skipping one seat of a hold would break the confirm's count.
- It runs for every company with RLS bypassed, so every join carries `TenantId`.
- Each batch runs in `withDeadlockRetry`: it touches quota rows of several shows.
- It takes no lock on `Show`: a show can't leave OPEN or CLOSED under it in a way that matters, because cancelling ends the holds itself
  with the same compare-and-set.
- There is no grace period any more. A customer who is paying is protected by a longer hold (next).

### While the customer pays (D7, D115)
Built (D136): `packages/booking-core/src/payment.js`.

The old grace period only stopped the sweeper; another buyer could still take the seat. Instead, **starting a payment extends the
hold, once**, on both tables, in the transaction that creates the payment (payments.md → Starting a payment):

- `ExpiresAtUtc` = the later of the current one and now + `PAYMENT_WINDOW_SECONDS` (default 1680, D136). `PaymentStartedAtUtc` is set with it; a hold
  that has it is never extended again, so nobody keeps seats by starting payments over and over.
- **At most two holds per session and show in an hour may start a payment**, not counting those that became a booking; a third is 409 `HELD_TOO_LONG`. One whose order the gateway never made doesn't count. Otherwise hold, start a payment,
  release and hold again would keep seats for ever, because the time of a payment isn't counted above. Counted under the buyer's locks.
- Only while the show isn't over and the hold is ACTIVE, not expired, and **all** its seats still carry its id (rowcount); else 409 `HOLD_EXPIRED`. A show that ends before an order could: 409 `SHOW_NOT_OPEN`.
- The gateway order expires `PAYMENT_SETTLE_SECONDS` (default 600, and at least the adapter's `settleSeconds`) **before** the hold, so a payment made at the last
  second still finds its seats when the message about it is a little late. The gateway's own shortest order time decides the final
  numbers (Q2).

## The show row lock (D93)

Hold, payment start, release, confirm and cancelling a booking start by reading the show row with a shared lock that lasts until they
commit. They share it, so they don't wait for each other. **Cancelling a show, taking it off sale, closing it, and changing its prices or
channels** update the show row first. So each side either comes first and is seen, or waits and then sees the other.

**Every one of these transactions runs in `withDeadlockRetry`, outermost**, not only the hold.

**Lock order, everywhere:** screen lock (backoffice.md) → `Show` → the buyer's application locks (session, then address) → `SeatHold` → `Booking`, `BookingSeat` → `ShowOnlineQuota` →
`ShowSeat` → `Payment` → `Refund`. Hold and confirm never take the screen lock. Confirm writes its `BookingSeat` rows after `ShowSeat` (D131): they are new, so nobody else waits for them.

### Cancelling a show
1. `UPDATE Show SET Status = 'CANCELLED' … WHERE Status = @expected`. The layout version stays for now (step 5 decides). It waits for every hold and confirm already running, and every later
   one waits for it.
2. Then look for CONFIRMED bookings. There are some and the request didn't say `cancelBookings: true` → 409 `HAS_BOOKINGS` with their
   number (from Week 6 also how many of them are checked in: those people sit in the hall, D128), and step 1 rolls back too. With `cancelBookings` the user needs `Bookings:edit` as well (403).
3. End its ACTIVE holds (RELEASED). A payment that still arrives for one is refunded automatically.
4. Cancel its bookings and their `BookingSeat` rows with set-based statements, and set `ShowSeat` rows that are HELD or BOOKED to AVAILABLE and `UsedSeats` to 0. No refunds: customers get their money at the box office (D107).
5. A show that never had a booking gives up its seats, quotas and layout version, as today (D110). **One that ever had a booking, cancelled
   ones included, keeps them** (D111); who had which seat is in `BookingSeat`.

### Taking a show off sale
Same first step. Refused with 409 `HAS_BOOKINGS` when a `Booking` of **any** status exists for the show, and with 409 `SEATS_SOLD` while a hold is
ACTIVE and not expired. It asks `Booking` and `SeatHold`, not `ShowSeat`, whose rows forget a cancelled booking and are purged after 90 days
(D111). Expired holds are ended in the same transaction.

## Confirm

Built: `confirm(ctx, holdId, record)` in booking-core (D131). `record` writes the payment in the same transaction (step 4). A refusal is a `NoBookingError` with its `outcome`; a hold that is a booking already comes back with `created: false`, and the
caller tells a repeat from a second payment. Nothing calls it before the payment parts: no route gives a ticket without money.

Started by a verified payment (payments.md), or by a partner or the POS that took the money itself. One transaction:

0. The shared lock on the show. Only OPEN or CLOSED confirms (CLOSED: the hold was taken before it closed), **and only while the show isn't over** (`EndsAtUtc > now`), else `SHOW_OVER`: a worker
   that was down all evening must refund a payment for the 18:30 show, not make a ticket. CANCELLED is `SHOW_CANCELLED`; DRAFT is
   `HOLD_ENDED` (it was taken off sale, which ended the hold).
1. `UPDATE SeatHold SET Status = 'CONVERTED', EndedAtUtc = now WHERE TenantId AND Id AND Status = 'ACTIVE'`. No check on the time: a hold that ran out but whose
   seats nobody took can still become a booking.
2. Insert `Booking` (CONFIRMED) and, after step 3, one `BookingSeat` per `SeatHoldSeat`, amounts copied. The seller's GSTIN and legal name are copied too (D123), so a reprint after staff change them still shows the right ones
   (the cinema's own GSTIN, else the company's active main one in the cinema's state, else none; `202612301090-booking-seller`). A company can have several GSTINs in a state; a unique index allows one active main one, so this insert never makes two rows (D144). **No invoice number here:** a running number taken inside the confirm would make every sale of one GSTIN wait for one row. If we issue the invoice (Q60), a job gives out the numbers after the commit.
3. `UPDATE ShowSeat SET Status = 'BOOKED', BookingId = …, HoldId = NULL, HoldExpiresAtUtc = NULL WHERE TenantId AND ShowId AND HoldId AND Status = 'HELD'`.
   From the hold's `SeatHoldSeat` rows; the number of rows must equal the number of seats.
4. `UPDATE Payment SET Status = 'CAPTURED', Outcome = 'BOOKED', BookingId = … WHERE Id AND Status <> 'CAPTURED'`: 1 row, or everything rolls back.
5. Nothing about the email: the new row carries a mark (`Booking.EmailDueAtUtc`, a column default), and a job queues the confirmation afterwards (backoffice.md → Booking emails, D143).

The quota places stay used; the block state is not checked, because the hold was allowed.

**0 rows in step 1 means:**
- the hold is CONVERTED **by this same payment or partner reference** → return that booking (a retry);
- CONVERTED **by another payment** → this is a second payment for the same seats: refund it. Returning the booking here
  would hide that the customer paid twice;
- RELEASED or EXPIRED → no booking is possible.

**When no booking is possible** (`HOLD_ENDED`, `SEATS_LOST`, `SHOW_CANCELLED`, `SHOW_OVER`, `REFUNDED_OUTSIDE`, `ALREADY_BOOKED`, `AMOUNT_MISMATCH`) the transaction rolls back
completely and the money is settled as "refund due" (payments.md → One capture, one outcome). Only these named reasons lead to a refund. A deadlock, a time-out
or a bug is not one of them: nothing is stored and it is tried again.
For a partner or the POS there is no money on our side: they get 409 (`HOLD_EXPIRED` or `SHOW_NOT_OPEN`) and settle with their customer.

**Last safety net:** `UQ_BookingSeat_Show_Seat ON BookingSeat (ShowId, SeatId) WHERE Status = 'CONFIRMED'`. The seats are written after step 3, so a seat somebody else bought is
noticed there first; hitting this index means something above is broken: roll back, log at error level, settle as `SEATS_LOST`.

**Partner and POS confirm:** the partner sends `amountPaise` (must equal the hold's total, else 409 `PRICE_MISMATCH`), its own reference
(unique per partner, so one sale can't be recorded twice under two keys; the same reference on **another** hold is 409 `DUPLICATE`) and, at the box office, a payment mode from the client's list
(`Master.PaymentMode`: active, `AllowOffline`; a reference number where the mode asks for one).

## Vouchers
Built: `voucher.js` (D142); the rules are made in the back office (backoffice.md → Vouchers).
- `PUT /api/booking/holds/:holdId/voucher { code }` puts a code on the guest's own hold, in place of the one it may have; `DELETE` takes it off.
  Both need an `Idempotency-Key` and answer with the hold: `totalPaise` (unchanged), `discountPaise`, `toPayPaise`, `voucherCode`. The client never sends an amount.
- **Price and tax of the seats never change.** The discount stands beside them: `DiscountPaise` on the hold, the payment and the booking (Q62 may change this).
- **The discount** is worked out on what the seats of the voucher's categories cost (all seats when it names none), rounded down, and is never more than that. It leaves
  nothing to pay or at least ₹1, because the gateway takes no less; if it would leave less, the customer pays ₹1. What is left of a larger voucher is lost.
- **There is no table of uses.** The hold names its code and counts as a use while it is ACTIVE or CONVERTED. So a hold that is given back, runs out or loses its payment
  gives the use back by itself, and so does a payment without a ticket. A booking that is cancelled later, alone or with its show, stays a use. A hold that ran out counts until the sweeper has ended it, since it can still become a ticket.
- **Never more often than allowed.** Uses are counted under an application lock (`sp_getapplock`, per code, or per voucher and mobile number), taken after the hold's row and kept
  to the end of the transaction. Whoever waits longer than 2 seconds gets 503 `VOUCHER_IN_USE`. A shared code without a limit needs no lock.
- **One customer = the mobile number** given at payment, which nobody verifies. So the limit per customer is checked when the payment starts, before the number is stored, and
  again when it changes; not once money has been seen, because a paid customer gets the ticket.
- The voucher's dates and whether it is switched on are checked when the code is put on the hold; the hold then keeps its discount for the minutes it has left.
- A refusal is stored for its `Idempotency-Key` like any answer: after taking the voucher off, or for another try, the app sends a new key.
- After the payment has started the voucher can't be put on, changed or taken off (409 `PAYMENT_IN_PROGRESS`): the gateway was asked for that amount.
- **The whole price:** `POST /holds/:id/payment` makes the booking at once and answers `{ paymentId: null, bookingId }`: no gateway, no `Payment` row, no payment account needed.
- Refused: 422 `VOUCHER_INVALID` with a reason (api-conventions.md). A code that is unknown, switched off or hasn't started gets the same answer, `NOT_FOUND`.
  Refused codes are limited (tenancy-and-security.md → Rate limits), so codes can't be guessed.
- **Known and accepted (D142):** holds count as uses, so somebody can keep a limited shared code busy for as long as their holds run; the limit per customer can be got around
  with another number, and tells whoever asks whether a number has used a voucher, because nobody verifies numbers; many refused codes from one address block vouchers for all behind it, for an hour at most.
- Only holds of our own website and app: a partner's hold, the box office's included, gets `NOT_FOR_BOOKING`. The box office follows with the partner API (Week 8).

## Cancel a booking

- **Not in the customer app (D107).** The box office cancels through the partner API (partner-api.md → POS usage). BookMyShow and District cancel
  their own. A reason is required, and it is audited.
- One transaction after the shared lock on the show: `Booking` CONFIRMED → CANCELLED (compare-and-set; 0 rows → return it as it is, touch
  nothing), its `BookingSeat` rows → CANCELLED, quota places given back as stored in `SeatHoldQuota` for `Booking.HoldId` (the channel that **sold** it, not
  the one that cancels), `ShowSeat` BOOKED → AVAILABLE where `BookingId` matches (the block state
  stays).
- No `Refund` and no money on our side. Whole bookings only.
- **Until when (our proposal):** BookMyShow and District until the show starts; the box office until 24 hours after its end, like cancelling a show (D111). A
  ticket that was checked in (`Booking.CheckedInAtUtc`) can't be cancelled. Later is 422 `CANCELLATION_WINDOW_CLOSED`.

## Booking reference and ticket
- `PublicId` (UUID) in URLs; `BookingCode` = 10 random Crockford base32 characters, unique per tenant (made again on the rare
  clash; told apart from the other unique indexes by the index name; in a caller's transaction the caller tries again). Internal ids never leave the API.
- QR: `BookingCode`, a dot and 20 hex characters of an HMAC, so a made-up code is refused without a look at the database. Its key is derived from `CREDENTIALS_ENCRYPTION_KEY`, nothing is stored; the company is part of what is signed, so another company's QR is refused (D131). After a change
  of that key the old one stays in `CREDENTIALS_ENCRYPTION_OLD_KEYS` until the last show sold with it is over. Whether the ticket is still valid is always asked from the server.
- The guest reads the own ticket at `GET /api/booking/bookings/:bookingId`: code, QR text, show, seats with price and tax, and the seller. The app draws the QR from the text.

## Reading availability

| Read | Answer |
| --- | --- |
| shows of a cinema or film on a date, for this channel | film, language, format, times, censor rating, price per category, and per show how many seats are left (never more than the channel's quota still allows); one page of shows, counted in one grouped query |
| layout of a show | grid, categories with icon and colour, seats with label and position. The seats never change for a show on sale, a category's name or colour can: kept by the browser for 5 minutes, then asked again with the answer's `ETag` |
| status of a show | one letter per seat in the layout's order (`A` available, `T` taken, `B` broken), prices per category, and per category whether it is open on this channel (`opensAtUtc`, sold out by quota). `Cache-Control: no-store` |

- **Prices are not in the cached part:** they can change while a show is on sale.
- The layout and the letters come from one layout version: a show that was opened again on another one in between is a 404, never a mixed map the browser keeps (D128).
- Only shows this channel may sell are listed; any other show is 404 for a partner.
- Reading needs no guest session: anyone on the company's web address sees shows and seats (D120). A session starts when somebody wants to hold.
- A category that opens later on this channel counts 0 seats left and says when it opens. The list is asked by cinema, by film or both, always for one business date.
- A buyer sees `available`, `taken`, or `broken` (only with `Cinema.ShowBrokenSeatsOnline`). Held, sold and blocked look the same, and
  nobody learns who holds a seat.
- An expired hold counts as available in the read, as in the claim. A read never decides a sale.

## Correcting past bookings after a rebate change (D10, D117)
Not built until the client's procedure is known (Q32); today the option is refused. Then: saving the rebate only **queues** a
`RebateCorrection` row in the same transaction, and a job does the work in batches of 500 bookings, one short transaction each, remembering how far it
came. When it reaches the end and no hold of the film from before the save is ACTIVE any more, it looks once more at bookings confirmed since the rebate was saved: their
hold was priced with the old rows. The procedure's contract changes from "one film" to "one film and a range of bookings".

## Tests that must exist
Integration tests on a real SQL Server, unless noted.
- 200 holds at once on one seat → exactly 1 succeeds. Overlapping holds of several seats → never a partial claim, never two owners.
- An expired hold is claimed by somebody else; its first owner confirms → no booking, refund due; the new owner's hold is untouched.
- Confirm after expiry with the seats still free → booking. Confirm twice, and from 3 paths at once → one booking.
- **Two payments captured for one hold → one booking and one refund.**
- Payment started just before the hold ends → another buyer can't take the seats; starting it again doesn't extend further.
- Release racing confirm, sweeper racing confirm, sweeper racing release → one of them wins whole; the quota comes back exactly once.
- A hold of 3 expires after 2 of its seats were claimed by others → 1 seat freed, 3 quota places back.
- Cancel show racing hold and confirm → never a confirmed booking on a cancelled show.
- Cancel a booking twice, the seat sold again in between → the new booking keeps its seat.
- A show with only a cancelled booking can't be taken off sale and keeps its seats when cancelled.
- Block state (D90): blocked while held or booked stays blocked after expiry, release and cancel; every row of the "which setting wins" table.
- Each row of the step 0 table, for each side; the price changed between quote and claim; the channel closed between them.
- Couple seats: half a pair is refused.
- Another company's show, hold or booking → 404. Another partner's, guest's or customer's hold in the same company → 404.
- Blocking 100 seats across 70 shows while another cinema sells → its holds don't wait.
- The box office key of cinema 1 can't hold, confirm, read or cancel at cinema 2.
- Quote inside a transaction throws; the same key sent twice during a price change gives one hold.
- Booking made by the webhook alone has the buyer's name, mobile and email.
- An expired, unswept hold that fills the quota doesn't stop the next buyer.
- Many sessions of one address at the same moment, and one session on many shows → never more seats than the limit.
- Two buyers in the same show: a confirm, release or sweep of one never waits for the seats of the other.
- A film rule without a limit makes no quota write; every seat's letter belongs to the same seat in the layout.
- Query counts: a hold of 1 seat and of 10 seats run the same number of statements at one price.
