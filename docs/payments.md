# Payments

One gateway in scope; the client picks it (Razorpay, Cashfree, PayU…). Build
behind an adapter so the choice doesn't leak into booking logic.

## Adapter contract (`packages/booking-core/payments/adapter.js`)

```js
createOrder({ tenantConfig, amountPaise, currency, receipt, customer, returnUrl, expiresAtUtc })
  -> { gatewayOrderId, checkoutPayload }      // same receipt again → the same order
fetchOrderStatus({ tenantConfig, gatewayOrderId })
  -> { status: 'PAID'|'PENDING'|'FAILED', amountPaise, gatewayPaymentId, method }
minOrderSeconds                               // the gateway's shortest order time
verifyWebhook({ tenantConfig, rawBody, headers }) -> { valid, eventId, gatewayOrderId, receipt, type, data }
createRefund({ tenantConfig, gatewayPaymentId, amountPaise, refundRef })
  -> { gatewayRefundId, status }
fetchRefundStatus(...)
```

One implementation file per provider. Nothing outside the adapter knows the
provider's field names.

## Credentials
Per tenant, in `PaymentGatewayConfig`, secrets encrypted with AES-256-GCM.
No env-var fallback (a fallback is how money ends up in the wrong merchant
account). Admin UI is write-only for secrets.

## Flow

```
web app            booking service                     gateway
  │ POST /holds ─────▶ hold seats (price and tax fixed)
  │ POST /holds/:id/payment (Idempotency-Key)
  │                    Payment CREATED + hold extended
  │                    createOrder ──────────────────────▶
  │ ◀── checkoutPayload Payment PENDING
  │ hosted checkout ──────────────────────────────────────▶ customer pays
  │ redirect back ─▶ GET /payments/:id  → fetchOrderStatus (server asks gateway)
  │                                    webhook ◀────────── payment captured
  │                    settle() → booking, or refund due
```

## Payment states (D6, D116)

One `Payment` row per gateway order, always tied to a **hold** (the booking doesn't exist yet).

| Status | Meaning |
| --- | --- |
| CREATED | saved by us, the gateway order isn't confirmed yet |
| PENDING | the order exists; the customer can pay |
| FAILED, EXPIRED | the gateway said so. **Not final:** a late capture still counts |
| CAPTURED | the gateway has the money. Final, and always with an `Outcome`: `BOOKED` or `REFUND_DUE` |

**The rule that settles D6:** CAPTURED and its outcome are written in one statement, and a CHECK allows neither without the other
(`BOOKED` needs a `BookingId`, `REFUND_DUE` comes with a `Refund` row in the same transaction). So "we have the money and nothing
happened" can't be stored.

### Starting a payment
1. Transaction: shared lock on the show (still OPEN or CLOSED), the hold by its owner, then
   - a live payment (CREATED or PENDING) exists → continue with that one, never a second. A filtered unique index on the hold guarantees it;
   - else extend the hold (booking-engine.md → While the customer pays) and insert `Payment` CREATED with the hold's `TotalPaise`. A retry after a
     failed payment finds the hold already extended; with less than the gateway's shortest order time left it is 409 `HOLD_EXPIRED`.
2. **After the commit**, `createOrder` with `receipt = Payment.PublicId` and an expiry `PAYMENT_SETTLE_SECONDS` before the hold ends. No lock is held while
   we wait for the gateway.
3. `UPDATE Payment SET Status = 'PENDING', GatewayOrderId = … WHERE Status = 'CREATED'`.

If the process stops between 2 and 3, asking again calls `createOrder` with the same receipt; the adapter must then return the same order. The
webhook carries the receipt too, so such a payment is found even without its order id.

### One capture, one outcome: `settle(payment, facts)`
The only way to CAPTURED. The status check after the redirect, the webhook and the reconciliation job all call it with what the **gateway** said.

1. Not captured according to the gateway → only CREATED/PENDING → FAILED or EXPIRED; the hold stays, so the customer can try again.
2. Captured, and the amount and currency are exactly right → **transaction A**: the confirm (booking-engine.md → Confirm), whose last step sets CAPTURED and
   BOOKED. From **any** earlier status, FAILED and EXPIRED included.
3. The confirm answers with one of its named reasons, or the amount is wrong → A has rolled back, then **transaction B**:
   `UPDATE Payment SET Status = 'CAPTURED', Outcome = 'REFUND_DUE', OutcomeReason = … WHERE Id AND Status <> 'CAPTURED'` and, only with 1 row, insert
   `Refund` for the **captured** amount.
4. 0 rows in A or B → somebody else has settled it: read and return that result.

- **A crash anywhere** leaves the payment not captured on our side. The webhook or the job runs `settle` again, and it ends the same way once.
- **A second payment for one hold** (a slow UPI payment after a new try): the first to settle gets the booking, the other `ALREADY_BOOKED` and its
  money back.
- `AMOUNT_MISMATCH` is refunded and logged at error level for staff. Never a ticket for a short payment. (Switch off gateway-side offers in the
  merchant dashboard.)
- The browser's redirect is only a hint to ask the gateway.

### Webhook
- `POST /api/booking/webhooks/:provider/:tenantCode`, with `express.raw()` **before** `express.json()`; the signature is checked with that company's
  secret in constant time. A bad signature is 401, logged, and not stored: anybody could fill the table.
- Store `PaymentWebhookEvent` (unique on company, provider and event id), run `settle`, then set `ProcessedAtUtc`.
- **A repeated event is skipped only when `ProcessedAtUtc` is set.** Otherwise it is processed again: the first run may have crashed.
- Always 200 once stored. A failure is logged and left for the job.
- Unknown order → stored, 200, logged. The tenant is never guessed.

### Reconciliation job (`reconcilePayments`, every 2 min)
- Webhook events stored but not processed for more than 1 minute → `settle` again.
- Payments that aren't CAPTURED, **FAILED and EXPIRED included**, are asked at the gateway at 3 min, then with growing gaps, until 72 h after they were
  created (`NextCheckAtUtc`, filtered index).
- A payment is taken with a compare-and-set on `NextCheckAtUtc`, so two workers never ask about the same one, and the gateway is called with no transaction open.
- Still CREATED after 15 min with no order at the gateway → EXPIRED.

## Refunds (D8, D107)
- **Only for money that got no ticket.** A confirmed booking is never refunded here, whoever cancels it: the customer goes to the box office.
- The `Refund` row is made in transaction B, for the full captured amount. **One per payment** (unique index on `PaymentId`), so there is no sum of
  earlier refunds to get wrong.

| Status | Next |
| --- | --- |
| PENDING | the job sends it: `createRefund` with `refundRef = Refund.PublicId` |
| SENT | the job asks `fetchRefundStatus` until it is final |
| SUCCEEDED | done, final |
| FAILED | logged at error level and listed for staff; "try again" (`Refunds:edit`, audited) puts it back to PENDING |

- The job (`sendRefunds`, every 1 min) takes both PENDING and SENT, so **a crash before or during sending loses nothing**. A row is taken with a compare-and-set
  on `NextAttemptAtUtc`, and growing gaps follow a failure.
- A lost answer from the gateway is sent again with the same `refundRef`, which the gateway must treat as the same refund. An adapter whose gateway can't do
  that has to look the refund up by reference before it sends. The same holds for "try again": a new reference is used only after the gateway
  confirmed the old one failed (`Attempt` is part of the reference).

## Partner and POS payments
They take the money themselves. Confirm writes a `Payment` directly as CAPTURED and BOOKED, with `Provider` `PARTNER` or `OFFLINE`, their reference and, at the
box office, the `PaymentModeId` from the client's own list. No gateway call and never a `Refund`.

## Free bookings
Parked with vouchers (D79). Until then a total of 0 is refused at the hold.

## Before the first gateway secret is stored
`secretBox` gets a key id in front of each secret (so the key can be changed) and binds the secret to its company (as additional data), so a value copied
to another company's row can't be read.

## Tests
- Signature good, bad, missing; a repeated event; an event repeated after a crash before `ProcessedAtUtc`; events out of order.
- `settle` from 3 paths at once → one booking. FAILED, then captured → a booking while the hold lives, else a refund.
- Two payments captured for one hold → one booking, one refund.
- Stop the process after every single step (order created, captured at the gateway, A rolled back, refund sent) → running again ends as one booking or one refund.
- Wrong amount, too low and too high → refund of what was captured, no booking.
- Lost webhook → the job confirms. Seats gone → one automatic full refund. Refund job on two workers → one refund at the gateway.
