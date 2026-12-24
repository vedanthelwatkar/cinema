# Payments

One gateway in scope; the client picks it (Razorpay, Cashfree, PayU…). Build
behind an adapter so the choice doesn't leak into booking logic.

## Adapter contract (`packages/booking-core/payments/adapter.js`)

```js
createOrder({ tenantConfig, amountPaise, currency, receipt, customer, returnUrl, expiresAtUtc })
  -> { gatewayOrderId, checkoutPayload }      // same receipt again → the same order
fetchOrderStatus({ tenantConfig, gatewayOrderId, receipt })
  -> { status: 'PENDING'|'CLOSED', captures: [{ gatewayPaymentId, amountPaise, currency, method }], checkoutPayload }
     // CLOSED = this ORDER can never be paid any more; a failed attempt alone is still PENDING.
     // captures = every one of them: some gateways can take money twice for one order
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
account). A payment keeps the config that took it (`Payment.PaymentGatewayConfigId`): its status, webhook and refund always use that one. So a
config with payments is deactivated and a new one added, never overwritten with another merchant. Admin UI is write-only for secrets.

At most one active config per company and environment (unique index); which environment is used is a setting of the installation, so a sandbox account can't take real
bookings by accident. While a webhook secret is being changed, the old and the new one are both accepted.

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
| FAILED, EXPIRED | the gateway says the **order** can't be paid any more; one failed attempt changes nothing. **Not final:** a late capture still counts |
| CAPTURED | the gateway has the money. Final, and always with an `Outcome`: `BOOKED` or `REFUND_DUE` |

**The rule that settles D6:** CAPTURED and its outcome are written in one statement, and a CHECK allows neither without the other
(`BOOKED` needs a `BookingId`, `REFUND_DUE` comes with a `Refund` row in the same transaction). So "we have the money and nothing
happened" can't be stored. The time in between is covered by `CaptureSeenAtUtc` (`settle`, step 0).

### Starting a payment
1. Transaction: shared lock on the show (still OPEN or CLOSED, and not over), then the hold by its owner **with an update lock** (`UPDLOCK`). It must be ACTIVE, not expired and still own all
   its seats, **also when a payment already exists**: nobody is sent to pay for a hold that has ended. Then, in a new statement:
   - a live payment (CREATED or PENDING) exists → continue with that one, never a second. A filtered unique index on the hold guarantees it;
   - else store the buyer's details on the hold, extend it (booking-engine.md → While the customer pays) and insert `Payment` CREATED with the hold's `TotalPaise`. A retry after a
     failed payment finds the hold already extended. In every case, with less than `minOrderSeconds + PAYMENT_SETTLE_SECONDS` left it is 409 `HOLD_EXPIRED`.
2. **After the commit**, `createOrder` with `receipt = Payment.PublicId` and an expiry `PAYMENT_SETTLE_SECONDS` before the hold ends. No lock is held while
   we wait for the gateway.
3. `UPDATE Payment SET Status = 'PENDING', GatewayOrderId = … WHERE Status = 'CREATED'`.

If the process stops between 2 and 3, asking again calls `createOrder` with the same receipt; the adapter must then return the same order. The
webhook carries the receipt too, so such a payment is found even without its order id. Several gateways make a second order for the same receipt: their adapter looks the order up by
receipt first, and step 2 runs for one request at a time per payment: step 1 sets
`Payment.OrderRequestedAtUtc` with a compare-and-set, and while that is younger than `OUTBOUND_TIMEOUT_MS` (plus 5 s) and no order is stored, a second request gets 409 `PAYMENT_IN_PROGRESS`.

**With the idempotency code** this is the one flow that writes before its answer is stored, because the gateway may not be called inside a transaction: step 1 runs in its own
transaction and may be repeated safely, step 2 has none, and step 3 is a transaction of its own **before** `respondIdempotent`, which then only stores the answer. (If the customer's
connection drops during step 2 the key is released at once, and `respondIdempotent` would refuse and roll the order id back with it.) When step 3 changes 0 rows (another
request, or the webhook, was first), read the payment again and answer for the **stored** order, never for our own; no longer PENDING → 409 `HOLD_EXPIRED`, with nothing to pay. For a repeat the checkout data comes from
`fetchOrderStatus`; it isn't stored. An order of ours that lost this race is unknown to the customer, and `settle` finds it by receipt if it is ever paid.

At boot: `PAYMENT_WINDOW_SECONDS − PAYMENT_SETTLE_SECONDS` must be at least the adapter's `minOrderSeconds` plus 60, or the service doesn't start. The default window goes up if the
gateway needs it.

### One capture, one outcome: `settle(payment, facts)`
The only way to CAPTURED. The status check after the redirect, the webhook and the reconciliation job all call it with what the **gateway** said.

0. Captured → **first note it**, in a statement of its own: `CaptureSeenAtUtc`, `GatewayPaymentId`, `CapturedPaise`, `CapturedCurrency` and the order id, where none was noted yet.
   Whatever goes wrong after this, we know that there is money.
1. No capture: the order is still open → change nothing (a UPI payment may take minutes, and one failed attempt isn't the end). The order is closed →
   CREATED/PENDING → FAILED or EXPIRED; the hold stays, so the customer can try again.
2. Captured, and the amount and currency are exactly right → **transaction A**: the confirm (booking-engine.md → Confirm), whose last step sets CAPTURED and
   BOOKED. From **any** earlier status, FAILED and EXPIRED included.
3. The confirm answers with one of its named reasons, or the amount is wrong → A has rolled back, then **transaction B**:
   `UPDATE Payment SET Status = 'CAPTURED', Outcome = 'REFUND_DUE', OutcomeReason = … WHERE Id AND Status <> 'CAPTURED'` and, only with 1 row, insert
   `Refund` for the **captured** amount.
4. 0 rows in A or B → it is settled already: read and return that result.
5. **Every capture counts.** A capture whose `GatewayPaymentId` isn't the noted one is a second payment on the same order. It gets a `Payment` row of its own (`DuplicateOfId` = the first
   one, CAPTURED, `REFUND_DUE`, reason `DUPLICATE_CAPTURE`) and its `Refund`, in one transaction. `(TenantId, Provider, GatewayPaymentId)` is unique, so it happens once.

- **A crash anywhere** leaves the payment not captured on our side. The webhook or the job runs `settle` again, and it ends the same way once.
- **A second payment for one hold** (a slow UPI payment after a new try): the first to settle gets the booking, the other `ALREADY_BOOKED` and its
  money back.
- The currency is fixed when the payment starts: the cinema's, else the company's, else the country's.
- Starting payments is limited per session and per IP address, like holds.
- `AMOUNT_MISMATCH` is refunded and logged at error level for staff. Never a ticket for a short payment. (Switch off gateway-side offers in the
  merchant dashboard.)
- The browser's redirect is only a hint to ask the gateway. `GET /payments/:id` doesn't ask once the payment is CAPTURED, and at most every 3 seconds before.

### Webhook
- `POST /api/booking/webhooks/:provider/:tenantCode`, with `express.raw()` **before** `express.json()`; the signature is checked with that company's
  secret in constant time. A bad signature is 401, logged, and not stored: anybody could fill the table.
- Store `PaymentWebhookEvent` (unique on company, provider and event id), run `settle`, then set `ProcessedAtUtc`.
- **A repeated event is skipped only when `ProcessedAtUtc` is set.** Otherwise it is processed again: the first run may have crashed.
- Always 200 once stored. A failure is logged and left for the job.
- The route has its own limit per IP address and a body limit of 256 KB, because it is mounted before the general ones. An unknown company code gets the same 401 as a bad signature.
- Events that aren't about a payment are stored and marked processed. Processed events are deleted after 90 days.
- Unknown order → stored, marked processed, 200, logged at error level. The tenant is never guessed.
- What the event says is only a reason to look: `settle` gets its facts from `fetchOrderStatus`.

### Reconciliation job (`reconcilePayments`, every 30 s)
- Webhook events stored but not processed for more than 20 seconds → `settle` again, for 24 h; after that the payment's own checks below go on.
- Payments that aren't CAPTURED, **FAILED and EXPIRED included**, are asked at the gateway at 3 min, **always once 10 seconds after the order's end** (so a payment made
  at the last moment still finds its hold, which lives 2 minutes longer), then with growing gaps, until 72 h after they were created (`NextCheckAtUtc`,
  filtered index).
- **A payment with `CaptureSeenAtUtc` never ages out.** It is tried until it is settled; from the fifth failure on every try is logged at error level, and staff see it in the
  list of payments that need attention.
- A payment is taken with a compare-and-set on `NextCheckAtUtc`, so two workers never ask about the same one, and the gateway is called with no transaction open.
- Still CREATED after 15 min with no order at the gateway (asked by receipt) → EXPIRED.
- The job finds its rows across companies, then does each one in a transaction of **that** company, so row-level security works as in a request. It and `sendRefunds` also run for a
  company that is suspended, as does the webhook: money already taken must still end as a booking or a refund.

## Refunds (D8, D107)
- **Only for money that got no ticket.** A confirmed booking is never refunded here, whoever cancels it: the customer goes to the box office.
- The `Refund` row is made in transaction B, for the full captured amount. **One per payment** (unique index on `PaymentId`), so there is no sum of
  earlier refunds to get wrong.

| Status | Next |
| --- | --- |
| PENDING | the job sends it: `createRefund` with `refundRef` = `PublicId` and `Attempt` (`…-1`) |
| SENT | the job asks `fetchRefundStatus` until it is final |
| SUCCEEDED | done, final |
| FAILED | logged at error level and listed for staff; "try again" (`Refunds:edit`, audited) puts it back to PENDING |

- The job (`sendRefunds`, every 1 min) takes both PENDING and SENT, so **a crash before or during sending loses nothing**. A row is taken with a compare-and-set
  on `NextAttemptAtUtc`, moved forward by more than `OUTBOUND_TIMEOUT_MS` so no second worker sends it meanwhile, and growing gaps follow a failure.
- Staff restricted to cinemas see and retry only refunds of shows in their cinemas (refund → payment → hold → show), else 404.
- A lost answer from the gateway is sent again with the same `refundRef`, which the gateway must treat as the same refund. An adapter whose gateway can't do
  that has to look the refund up by reference before it sends. "Try again" raises `Attempt`, and so uses a new reference, only after the gateway
  confirmed that the old one failed.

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
- Two payments captured for one hold → one booking, one refund. Two captures on **one order** → the same.
- A booking that keeps failing with an unexpected error → still tried after 72 h, and visible to staff.
- A failed attempt, then success on the same order → a booking; a UPI payment still open at the redirect stays PENDING.
- The company changes its merchant account → an earlier payment is still refunded from the old one.
- Stop the process after every single step (order created, captured at the gateway, A rolled back, refund sent) → running again ends as one booking or one refund.
- Wrong amount, too low and too high → refund of what was captured, no booking.
- The customer's connection drops while the order is being made → the order id is still saved. Two starts at once → one order.
- Continuing a payment whose hold was released or taken over → 409, no checkout.
- Lost webhook → the job confirms. Seats gone → one automatic full refund. Refund job on two workers → one refund at the gateway.
