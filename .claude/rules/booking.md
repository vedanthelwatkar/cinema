---
paths:
  - packages/booking-core/**
  - services/booking/**
  - services/partner/**
---

# Booking invariants (full detail: docs/booking-engine.md, docs/payments.md)

- `ShowSeat` is the only source of seat availability. Never decide availability in JS.
- Sale state (`Status` AVAILABLE/HELD/BOOKED) and block state (`SeatBlockId`, `BlockReason`,
  `BlockedOnline`, `BlockedPos`) are separate (D90). Hold, confirm, release, expiry and cancel never
  touch the block state.
- Hold = one conditional `UPDATE ShowSeat ... WHERE TenantId AND ShowId AND (Status='AVAILABLE' OR
  (HELD and expired)) AND SeatBlockId IS NULL AND` the buyer's side is not blocked (`BlockedOnline = 0`
  online, `BlockedPos = 0` at the box office); `@@ROWCOUNT` must equal the seat count or ROLLBACK +
  409 `SEATS_UNAVAILABLE`.
- Hold and confirm first take a shared lock on the `Show` row (`LOCK.HOLD`), kept to commit. Cancelling
  a show updates the show first, then looks for bookings (D93). Lock order: screen lock, `Show`,
  `SeatHold`, `ShowSeat`.
- Release and confirm find a hold by `TenantId` and its own customer or partner; anybody else's is 404.
- Never SELECT seat status and then UPDATE based on it.
- Confirm flips HELD → BOOKED only `WHERE TenantId AND ShowId AND HoldId = @holdId`. A cancelled or
  draft show is never confirmed: the payment is refunded in full.
- Never drop/relax `UQ_BookingSeat_Show_Seat` (filtered on Status='CONFIRMED').
- Every state change is compare-and-set on the expected status.
- `applyPaid()` is the only PENDING → PAID path; exact amount match in paise.
- Amounts are computed server-side from the hold; clients never send prices (partners send
  `amountPaise` only so we can reject a mismatch).
- Webhook route needs the raw body, mounted before `express.json()`.
- Side effects (emails, gateway refunds) happen after commit, via outbox/jobs; they never fail the booking.
- Deadlock 1205 → retry the whole transaction (max 3, jitter): `withDeadlockRetry(() => withTransaction(...))`, outermost only.
- Run the `booking-invariant-auditor` agent before finishing changes here.
