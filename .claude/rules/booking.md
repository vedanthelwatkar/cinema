---
paths:
  - packages/booking-core/**
  - services/booking/**
  - services/partner/**
---

# Booking invariants (full detail: docs/booking-engine.md, docs/payments.md)

- `ShowSeat` is the only source of seat availability. Never decide availability in JS.
- Hold = one conditional `UPDATE ShowSeat ... WHERE Status='AVAILABLE' OR (HELD and expired)`;
  `@@ROWCOUNT` must equal the seat count or ROLLBACK + 409 `SEATS_UNAVAILABLE`.
- Never SELECT seat status and then UPDATE based on it.
- Confirm flips HELD → BOOKED only `WHERE HoldId = @holdId`.
- Never drop/relax `UQ_BookingSeat_Show_Seat` (filtered on Status='CONFIRMED').
- Every state change is compare-and-set on the expected status.
- `applyPaid()` is the only PENDING → PAID path; exact amount match in paise.
- Amounts are computed server-side from the hold; clients never send prices (partners send
  `amountPaise` only so we can reject a mismatch).
- Webhook route needs the raw body, mounted before `express.json()`.
- Side effects (emails, gateway refunds) happen after commit, via outbox/jobs; they never fail the booking.
- Deadlock 1205 → retry the whole transaction (max 3, jitter): `withDeadlockRetry(() => withTransaction(...))`, outermost only.
- Run the `booking-invariant-auditor` agent before finishing changes here.
