# Payments

One gateway in scope; the client picks it (Razorpay, Cashfree, PayU…). Build
behind an adapter so the choice doesn't leak into booking logic.

## Adapter contract (`packages/booking-core/payments/adapter.js`)

```js
createOrder({ tenantConfig, amountPaise, currency, receipt, customer, returnUrl })
  -> { gatewayOrderId, checkoutPayload }      // what the web app needs to open hosted checkout
fetchOrderStatus({ tenantConfig, gatewayOrderId })
  -> { status: 'PAID'|'PENDING'|'FAILED', amountPaise, gatewayPaymentId, method }
verifyWebhook({ tenantConfig, rawBody, headers }) -> { valid, eventId, gatewayOrderId, type, data }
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
  │ POST /holds ─────▶ hold seats (price fixed)
  │ POST /holds/:id/payment (Idempotency-Key)
  │                    Payment PENDING, createOrder ─────▶
  │ ◀── checkoutPayload
  │ hosted checkout ──────────────────────────────────────▶ customer pays
  │ redirect back ─▶ GET /payments/:id/status  → fetchOrderStatus (server asks gateway)
  │                                    webhook ◀────────── payment.captured
  │                    applyPaid() → confirm booking (booking-engine.md)
```

### Rules
1. **Amount** comes from the hold's stored total. Client never sends an amount.
2. **One payment per hold at a time.** Creating a second order for a hold with a
   PENDING payment returns the existing one (idempotent), unless it is FAILED.
3. **`applyPaid(paymentId, gatewayFacts)`** is the only path from PENDING to PAID.
   It's called from three places — redirect status check, webhook, reconciliation
   job — and is a compare-and-set:
   `UPDATE Payment SET Status='PAID', … WHERE Id=@id AND Status='PENDING'`.
   Only the call that flips it proceeds to confirm the booking. The others return
   the current state.
4. **Exact amount match.** `gatewayFacts.amountPaise !== payment.AmountPaise` →
   don't confirm; mark `AMOUNT_MISMATCH`, alert staff. Never accept a short payment.
   (Disable gateway-side offers in the merchant dashboard; we handle discounts.)
5. A gateway failure signal sets `FAILED` only for that payment attempt; the
   hold stays ACTIVE until it expires so the customer can retry.
6. The browser redirect is a hint to go and ask the gateway — never proof.

### Webhook
- Route: `POST /api/booking/webhooks/:provider/:tenantCode`, mounted with
  `express.raw({ type: '*/*' })` **before** `express.json()`.
- Verify signature with that tenant's webhook secret (constant-time compare).
- Insert `PaymentWebhookEvent` with UQ on `(Provider, EventId)` — duplicate
  delivery = no-op 200.
- Always answer 200 quickly after storing; process inline but never let a
  processing error turn into a 5xx loop with the gateway (log + leave for
  reconciliation).
- Unknown order → store, 200, log (no tenant guessing).

### Reconciliation job (`reconcilePayments`, every 2 min)
- PENDING payments older than 3 min and younger than 24 h → `fetchOrderStatus`
  → `applyPaid` or mark FAILED/EXPIRED.
- Catches lost webhooks and closed browsers.

## Refunds
- **Only for money that got no ticket (D107):** the seats were gone, or the show was cancelled, before the confirm.
  A booking that was confirmed is never refunded here, whoever cancels it: the customer goes to the box office.
- Created as `Refund` PENDING, for the full amount, in the transaction that marks the attempt as failed. One per
  payment (unique index), so a repeated webhook can't pay twice.
- After commit, `createRefund` with `refundRef = Refund.PublicId` (gateway-side
  idempotency). Store `GatewayRefundId`, status.
- Refund job polls PENDING refunds until final.
- Refund amount ≤ captured amount minus previous refunds (checked in SQL).

## Free bookings
A booking whose total is 0 after a voucher skips the gateway and confirms
directly — only when a voucher made it 0. A zero total without a voucher is a bug → 422.

## POS & partner channels
They collect money themselves. `confirm` is called with
`paymentMode` (CASH/CARD/UPI/PARTNER) and an external reference; no gateway
call. Recorded as `Payment` with `Provider = 'OFFLINE'` or `'PARTNER'` for reports.

## Tests
- Webhook signature good/bad/missing; duplicate event; out-of-order events.
- applyPaid from 3 paths concurrently → one confirmation.
- Amount mismatch → not confirmed.
- Lost webhook → reconciliation confirms.
- Seats lost after payment → automatic full refund.
