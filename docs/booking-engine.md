# Booking engine

Lives in `packages/booking-core` (logic) and `services/booking` (HTTP + worker).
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

Foreign keys are composite with `TenantId`, like everywhere else (D20).

- **One moment of creation:** the rows are written when a show is **opened** (DRAFT → OPEN,
  backoffice.md → Scheduling), in that transaction, with a single `INSERT … SELECT` over the seats
  of the layout version for the show's business date. A draft show has no rows. "Published" in
  older text means opened.
- **How long the rows stay (D105):** they are needed while the show can sell, be cancelled or be refunded. After that
  `BookingSeat` holds who sat where. The back-office worker deletes the rows of shows that ended more than 90 days ago, in small batches.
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

### Customer seat-map payload (design, A58; built in Week 4)
The backoffice layout read repeats the layout's columns on every seat row (one query, fine for
an admin screen). The customer seat map is the hottest read in the system, so it is shaped
for size from the start:
- **Two parts, one round trip:** one batch returns two result sets: (1) show + layout metadata
  once (grid size, categories with colours and prices, legend); (2) the seats as compact rows
  (`SeatId, GridX, GridY, CategoryId, Status`, plus `Label` only where it isn't derivable from
  row + number). Nothing from the layout is repeated per seat.
- **Compact JSON:** `{ show, layout, categories: [...], seats: [[id, x, y, categoryIdx, s], …] }`
  with `s` a one-letter status; a 400-seat map is ~10 KB before compression.
- **Status-only refresh:** the client polls `GET …/seat-status` (same seat order, status letters
  only) instead of the whole map; the layout part is static for a published show and cacheable
  by the browser for the show's life (`ETag` = show id + layout version).
- **Compression:** gzip/brotli is the reverse proxy's job (IIS/ARR or nginx in front); the
  services don't compress. The Week 8 deploy checklist confirms it is on.

## Hold

Input: `showId`, `seatIds[]` (1..10), channel, principal. Server checks first
(in one round-trip where possible):
- show exists in tenant, `Status = 'OPEN'`, inside its booking window (online and partners until it closes, the box
  office until the closing job; backoffice.md → Scheduling), channel active and selling tickets, channel open (`ShowSalesChannel`), movie allowed on
  channel (`MovieSalesChannel`)
- online seat rules (`OnlineSeatRule`) for web/partner channels
- seat count ≤ max per booking; couple seats must be taken together
- customer has no other ACTIVE hold for the same show (release the old one first)

These first checks only give a quick answer. **What decides is read after the show is locked** (D97):
channel, booking window and price are read again in the transaction, because staff may change them in between.

Then, in one transaction (`withTransaction`, READ COMMITTED):

```sql
-- 0. shared lock on the show, kept to the end (D93); not OPEN any more → 409 SHOW_NOT_OPEN
SELECT Status FROM Show WITH (HOLDLOCK, ROWLOCK) WHERE TenantId = @t AND Id = @showId;
--    then read ShowSalesChannel, the booking window and ShowPrice: they are the ones charged
-- 1. create hold
INSERT INTO SeatHold (TenantId, PublicId, ShowId, Channel, CustomerId, PartnerId, ExpiresAtUtc, Status)
VALUES (@t, @publicId, @showId, @channel, @customerId, @partnerId, DATEADD(second, @ttl, SYSUTCDATETIME()), 'ACTIVE');
--    online channels: take the quota (above), and save on the hold how many places it took
-- 2. claim seats atomically
UPDATE ShowSeat
   SET Status = 'HELD', HoldId = @holdId,
       HoldExpiresAtUtc = DATEADD(second, @ttl, SYSUTCDATETIME()),
       UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = @t AND ShowId = @showId
   AND SeatId IN (@seatIds)              -- bound parameters, never string-built
   AND (Status = 'AVAILABLE'
        OR (Status = 'HELD' AND HoldExpiresAtUtc < SYSUTCDATETIME()))
   AND SeatBlockId IS NULL               -- no seat block, and not closed on the buyer's side (D90)
   AND ((@online = 1 AND BlockedOnline = 0) OR (@online = 0 AND BlockedPos = 0));
-- 3. if @@ROWCOUNT <> number of seats → ROLLBACK, 409 SEATS_UNAVAILABLE
```

- One UPDATE statement takes row locks in key order, so two holds racing for
  overlapping seats serialise; the loser updates fewer rows and rolls back.
- Deadlock (error 1205) → retry the whole transaction up to 3 times with jitter:
  `withDeadlockRetry(() => withTransaction(ctx, fn))` from `@cbp/db`. It wraps the outermost
  transaction only (it refuses to run inside one) and waits after the failed attempt has rolled
  back and released its connection.
- Response: `holdId` (public), `expiresAtUtc`, price + tax breakup (computed now,
  stored on the hold so the price shown is the price charged).
- Never `SELECT` status and then `UPDATE` — that is the race we are preventing.

### Release
- Customer/partner releases explicitly, or a new hold for the same show replaces it.
- **Own holds only:** release and confirm find the hold by `PublicId` with `TenantId` and the caller
  (`CustomerId = ctx.customerId`, or `PartnerId = ctx.partnerId`); anybody else's is 404. RLS separates
  tenants, not two customers or two partners of one tenant. Both get a test. A confirm started by a
  verified payment takes the hold from the payment row instead.
- **The hold first, and only while it is ACTIVE** (D97), in one transaction:
  1. `UPDATE SeatHold SET Status='RELEASED' WHERE TenantId=@t AND Id=@holdId AND Status='ACTIVE'`.
     0 rows → **stop, touch nothing else**: a payment has just confirmed it (CONVERTED), or it was already
     released or expired. The answer is the hold's state as it is now, so a repeat is harmless.
  2. Give back its quota places.
  3. `UPDATE ShowSeat SET Status='AVAILABLE', HoldId=NULL, HoldExpiresAtUtc=NULL WHERE TenantId=@t AND ShowId=@s AND HoldId=@holdId AND Status='HELD'`.

  Releasing without looking at the status would turn a CONVERTED hold into a RELEASED one; a repeated
  confirm would then find no booking and refund a valid ticket.

### Expiry sweeper (`releaseExpiredHolds`, every 30 s)
- Under `sp_getapplock('job:releaseExpiredHolds')`.
- In batches of 500: mark expired holds EXPIRED, then set their seats back to AVAILABLE (that order: Worker guardrails
  below) — **except** holds with a payment in progress that is younger than
  `HOLD_PAYMENT_GRACE_SECONDS` (default 120), so a customer who is paying at
  minute 7:59 isn't cut off.
- The hold UPDATE above already treats expired holds as free, so the sweeper is
  housekeeping, not correctness.

### Worker guardrails (design, A60; built with the Week 4 jobs)
- **Locks never queue:** periodic jobs take `sp_getapplock` with `@LockTimeout = 0` and
  `@LockOwner = 'Transaction'`; an instance that doesn't get it skips the run (the purge jobs
  already work this way, D62). Show-level locks taken by request paths (schedule changes) use
  `@LockTimeout = 5000` and answer 503 `SERVICE_BUSY` past it.
- **Small batches that skip what's busy, per hold, never per seat:** each batch first
  compare-and-sets the holds: `UPDATE TOP (500) SeatHold WITH (READPAST, ROWLOCK) SET Status =
  'EXPIRED' OUTPUT INSERTED.TenantId, INSERTED.Id WHERE Status = 'ACTIVE' AND ExpiresAtUtc < now` (grace-window
  holds excluded), then frees their seats in the same transaction: `UPDATE ShowSeat …
  FROM ShowSeat JOIN those ON TenantId, ShowId and HoldId WHERE Status = 'HELD'` (`ShowId` is in the
  `OUTPUT` too), and gives back each hold's quota places (the job runs for every
  tenant with RLS bypassed, so the join carries the tenant). A hold a confirm has locked is skipped whole (the
  confirm wins; the sweeper comes back in 30 s); READPAST is never applied to `ShowSeat`
  directly, where it could skip one seat of a hold and free another, failing the confirm's
  count check and forcing a refund. One short transaction per batch, at most 20 batches a run.
- **1205 retry:** `withDeadlockRetry` sleeps only after the failed attempt has rolled back and
  returned its connection, with jitter, at most 3 attempts (already the case in `@cbp/db`).
- **Shutdown:** the runner stops scheduling and waits for the batch in flight
  (`@cbp/common/jobs`).

## The show row lock (D93)

Hold and confirm start by reading the show row with a shared lock that lasts until they commit
(`LOCK.HOLD`; a plain read takes no lock under RCSI). Many holds and confirms share it, so they
don't wait for each other. **Cancelling a show** takes the exclusive side, in this order:

1. `UPDATE Show SET Status = 'CANCELLED' WHERE … AND Status = @expected`. It waits for every
   hold and confirm already running, and every later one waits for it.
2. Only then look for confirmed bookings. Whatever had confirmed is now visible.
3. Bookings exist and the request didn't ask to cancel them: 409 with their number, and everything
   rolls back, step 1 included. If it did: cancel them in this transaction,
   without refunds: the customers get their money at the box office (D107). A cancel that goes through also
   releases the show's active holds.

So a booking either exists before the cancel and is cancelled with it, or finds the show cancelled
and is never made. It is the parent/child lock the masters already use (`packages/db/src/locks.js`).
Taking a show off sale and closing it use the same order. Lock order everywhere: screen lock
(backoffice.md), `Show`, `SeatHold`, `ShowOnlineQuota`, `ShowSeat` (D97). Hold and confirm never take the screen lock.

## Confirm

Triggered by verified payment (payments.md), or directly for partner/POS
channels that collect payment themselves.

One transaction, after the shared lock on the show row. **First look at the hold:** already CONVERTED →
return its booking as it is now, whatever happened to the show since (a retry never refunds twice).
Otherwise only an OPEN or CLOSED show confirms (CLOSED: a hold taken before it closed). **Show
CANCELLED, or back to DRAFT:** no booking is made; the payment is refunded in full exactly as when the
seats are gone (below). The block state is not checked: the hold was allowed.
1. `UPDATE SeatHold SET Status='CONVERTED' WHERE TenantId=@t AND Id=@holdId AND Status='ACTIVE'` —
   0 rows → read it again: converted by a parallel confirm (return that booking: idempotent), else
   released or expired. What a captured payment does then is still to be settled before the
   booking engine is built (review D6): it must end as a booking or a full refund, never neither.
2. Insert `Booking` (Status CONFIRMED) and one `BookingSeat` per seat with the
   price/tax snapshot from the hold.
3. `UPDATE ShowSeat SET Status='BOOKED', BookingId=@b, HoldId=NULL, HoldExpiresAtUtc=NULL
    WHERE TenantId=@t AND ShowId=@s AND HoldId=@holdId AND Status='HELD'` — rowcount must equal seat
   count. Note: no expiry condition here: a held seat whose hold expired but was
   not yet re-claimed by someone else can still be confirmed.
4. `BookingSeat` has filtered unique index
   `UQ_BookingSeat_Show_Seat ON BookingSeat (ShowId, SeatId) WHERE Status='CONFIRMED'`.
   A violation here means something above is broken: roll back, alert, refund.
5. Voucher redemption RESERVED → USED. Queue confirmation email (outbox) in the same transaction.

### Payment arrives but seats are gone
If step 3 updates fewer rows (hold expired **and** another customer took the seat):
roll back, mark booking attempt `FAILED_SEATS_LOST`, and **auto-refund** the
payment in full. Log + audit. This is rare because of the payment grace window.

## Cancel

- **Not in the customer app (D107).** A ticket is cancelled at the box office: the POS calls the partner API
  (partner-api.md → POS usage), also for a ticket bought on our website or app. BookMyShow and District cancel their
  own bookings the same way. A reason is required, and it is audited.
- Transaction: `Booking CONFIRMED → CANCELLED` (compare-and-set), BookingSeats →
  CANCELLED, quota places given back, ShowSeat BOOKED → AVAILABLE where `ShowId = @s AND BookingId = @b`
  (the block state stays), voucher USED →
  RELEASED or kept as used (decided with vouchers, Q35).
- **No `Refund` is created and no money moves on our side:** the box office pays the customer. The only refund we
  make is for a payment that got no ticket (above; payments.md → Refunds).
- Partial cancellation (some seats): out of scope unless the client asks — whole
  booking only.

## Booking reference & ticket
- `Booking.PublicId` (UUID) used in URLs; `BookingCode` = 10-char Crockford base32
  for humans (unique per tenant). Internal integer ids never leave the API.
- Ticket payload for QR: `BookingCode` + HMAC so the POS can verify offline-ish.

## Pricing at hold time
`booking-core/pricing.js`: the seat's price is the show's `ShowPrice` for its category (the 3D price
when the show's format is 3D, backoffice.md → Prices). The tax breakup comes from the **`TaxProvider`**
(tax-engine.md, D75, D105): the client's procedure, in development too. It is called at the hold, **before** the transaction that
claims the seats, once per different price, so no seat is locked while the procedure runs (D105). Inside the transaction the price is read
again; when it changed meanwhile the hold is 409 `PRICE_MISMATCH`. The hold stores the price and the breakup exactly as returned, and confirm
copies them to the booking. All in paise; nothing in booking-core rounds or splits tax itself.
The procedure uses the rates of the day it is called, not of the show (Q52): opening a show only checks that a
price can be taxed, the hold decides the amounts. Voucher discounts are parked (D79).

## Tests that must exist
- 200 concurrent holds on the same seat → exactly 1 succeeds (integration, real SQL Server).
- Overlapping multi-seat holds → no partial claims.
- Expired hold re-claim; confirm-after-expiry-but-unclaimed; payment-after-seats-lost → refund.
- Confirm called twice / concurrently → one booking.
- Cancel twice → the second changes nothing: the seat, which may be sold again by then, stays as it is; no refund
  is created either time (D107).
- Cross-tenant: tenant B can't hold tenant A's show (404).
- Block state (D90): a seat blocked while held or booked stays blocked after expiry, release and
  cancel; releasing one of two covering blocks keeps the seat blocked; a seat blocked online is
  sold at the box office and the other way round; every row of the "which setting wins" table.
- Quota (D97): a hold of 3 expires after 2 of its seats were re-claimed → 3 places come back, once,
  also when release, sweeper and cancel race; a hold that fails on its seats uses no place.
- Release racing confirm → the booking stays, a repeated confirm returns it, no refund.
- Block 100 seats across 70 open shows while another cinema sells → its holds don't wait.
- Cancel show racing hold and confirm (D93): never a confirmed booking on a cancelled show; a
  payment that got no ticket is refunded once.
