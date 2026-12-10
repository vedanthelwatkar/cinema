# Booking engine

Lives in `packages/booking-core` (logic) and `services/booking` (HTTP + worker).
`services/partner` calls the same `booking-core` functions.

**Guarantee:** a seat for a show can be sold to at most one confirmed booking,
across every channel (web, POS, BookMyShow, District), every process and every
retry. The database enforces this, not the application.

## Seat state: `ShowSeat`

```sql
CREATE TABLE ShowSeat (
  ShowId            INT          NOT NULL,
  SeatId            BIGINT       NOT NULL,
  TenantId          INT          NOT NULL,
  SeatCategoryId    INT          NOT NULL,
  Status            VARCHAR(12)  NOT NULL,  -- AVAILABLE | HELD | BOOKED | BLOCKED
  HoldId            BIGINT       NULL,
  HoldExpiresAtUtc  DATETIME2(3) NULL,
  BookingId         BIGINT       NULL,
  UpdatedAtUtc      DATETIME2(3) NOT NULL,
  CONSTRAINT PK_ShowSeat PRIMARY KEY CLUSTERED (ShowId, SeatId),
  CONSTRAINT CK_ShowSeat_Status CHECK (Status IN ('AVAILABLE','HELD','BOOKED','BLOCKED')),
  CONSTRAINT CK_ShowSeat_Hold CHECK (
     (Status = 'HELD'   AND HoldId IS NOT NULL AND HoldExpiresAtUtc IS NOT NULL) OR
     (Status = 'BOOKED' AND BookingId IS NOT NULL) OR
     (Status IN ('AVAILABLE','BLOCKED') AND HoldId IS NULL AND BookingId IS NULL))
);
CREATE INDEX IX_ShowSeat_HoldExpiry ON ShowSeat (HoldExpiresAtUtc) WHERE Status = 'HELD';
```

- Rows are created in bulk when a show is **published** (backoffice): one per
  active seat in the show's `ScreenLayoutId`, with `BLOCKED` for seats under an
  active `SeatBlock`. Use a single `INSERT … SELECT` — not a loop.
- Changing the screen layout later does not affect published shows (they point
  at a layout version).
- Seat-map read = one query on the clustered key: `WHERE ShowId = @showId`.
  Seats whose hold has expired are reported as AVAILABLE even before the
  sweeper runs (`CASE WHEN Status='HELD' AND HoldExpiresAtUtc < SYSUTCDATETIME() THEN 'AVAILABLE' …`).

## Hold

Input: `showId`, `seatIds[]` (1..10), channel, principal. Server checks first
(in one round-trip where possible):
- show exists in tenant, `Status = 'OPEN'`, `IsPublished`, not started (or within
  allowed late-sale window), channel open (`ShowSalesChannel`), movie allowed on
  channel (`MovieSalesChannel`)
- online seat rules (`OnlineSeatRule`) for web/partner channels
- seat count ≤ max per booking; couple seats must be taken together
- customer has no other ACTIVE hold for the same show (release the old one first)

Then, in one transaction (`withTransaction`, READ COMMITTED):

```sql
-- 1. create hold
INSERT INTO SeatHold (TenantId, PublicId, ShowId, Channel, CustomerId, PartnerId, ExpiresAtUtc, Status)
VALUES (@t, @publicId, @showId, @channel, @customerId, @partnerId, DATEADD(second, @ttl, SYSUTCDATETIME()), 'ACTIVE');
-- 2. claim seats atomically
UPDATE ShowSeat
   SET Status = 'HELD', HoldId = @holdId,
       HoldExpiresAtUtc = DATEADD(second, @ttl, SYSUTCDATETIME()),
       UpdatedAtUtc = SYSUTCDATETIME()
 WHERE ShowId = @showId
   AND SeatId IN (@seatIds)              -- bound parameters, never string-built
   AND (Status = 'AVAILABLE'
        OR (Status = 'HELD' AND HoldExpiresAtUtc < SYSUTCDATETIME()));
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
- `UPDATE ShowSeat SET Status='AVAILABLE', HoldId=NULL, HoldExpiresAtUtc=NULL WHERE HoldId=@holdId AND Status='HELD'`
  + `SeatHold.Status = 'RELEASED'`. Idempotent.

### Expiry sweeper (`releaseExpiredHolds`, every 30 s)
- Under `sp_getapplock('job:releaseExpiredHolds')`.
- In batches of 500: set expired HELD seats back to AVAILABLE, mark their holds
  EXPIRED — **except** holds with a payment in progress that is younger than
  `HOLD_PAYMENT_GRACE_SECONDS` (default 120), so a customer who is paying at
  minute 7:59 isn't cut off.
- The hold UPDATE above already treats expired holds as free, so the sweeper is
  housekeeping, not correctness.

## Confirm

Triggered by verified payment (payments.md), or directly for partner/POS
channels that collect payment themselves.

One transaction:
1. `UPDATE SeatHold SET Status='CONVERTED' WHERE Id=@holdId AND Status='ACTIVE'` —
   0 rows → already converted (return the existing booking: idempotent) or released.
2. Insert `Booking` (Status CONFIRMED) and one `BookingSeat` per seat with the
   price/tax snapshot from the hold.
3. `UPDATE ShowSeat SET Status='BOOKED', BookingId=@b, HoldId=NULL, HoldExpiresAtUtc=NULL
    WHERE ShowId=@s AND HoldId=@holdId AND Status='HELD'` — rowcount must equal seat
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

- Customer: allowed until `CancellationPolicy.MinutesBeforeShow`; refund = policy
  percent minus fee. Staff: any time before show, reason required, audited.
- Transaction: `Booking CONFIRMED → CANCELLED` (compare-and-set), BookingSeats →
  CANCELLED, ShowSeat BOOKED → AVAILABLE where `BookingId = @b`, voucher USED →
  RELEASED if policy says so, create `Refund` (PENDING), queue email.
- Refund is sent to the gateway **after commit**; see payments.md.
- Partial cancellation (some seats): out of scope unless the client asks — whole
  booking only.

## Booking reference & ticket
- `Booking.PublicId` (UUID) used in URLs; `BookingCode` = 10-char Crockford base32
  for humans (unique per tenant). Internal integer ids never leave the API.
- Ticket payload for QR: `BookingCode` + HMAC so the POS can verify offline-ish.

## Pricing at hold time
`booking-core/pricing.js`: seat price from `ShowPrice` (by seat category) →
voucher discount (if any) → tax breakup via `@cbp/tax` using the policy
effective at the show's business date (see tax-engine.md). All in paise,
rounded per component to the paise with one rounding rule (half-up), defined
once in `money.js` and never re-implemented.

## Tests that must exist
- 200 concurrent holds on the same seat → exactly 1 succeeds (integration, real SQL Server).
- Overlapping multi-seat holds → no partial claims.
- Expired hold re-claim; confirm-after-expiry-but-unclaimed; payment-after-seats-lost → refund.
- Confirm called twice / concurrently → one booking.
- Cancel twice → one refund.
- Cross-tenant: tenant B can't hold tenant A's show (404).
