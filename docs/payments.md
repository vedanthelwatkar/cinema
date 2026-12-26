# Payments

One gateway in scope: **Cashfree**, for the website and app (D124). The POS takes its own payments and BookMyShow/District theirs. Build
behind an adapter so the choice doesn't leak into booking logic.

## Adapter contract (`packages/booking-core/src/payments`, `createGateways(env).of(provider)`)

```js
// tenantConfig = { environment: 'SANDBOX'|'PRODUCTION', credentials: { appId, secretKey, previousSecretKey? } }, secrets opened
createOrder({ tenantConfig, amountPaise, currency, receipt, customer: { id, name, mobile, email }, returnUrl, notifyUrl, expiresAtUtc })
  -> { gatewayOrderId, checkoutPayload }      // same receipt again → the same order
fetchOrderStatus({ tenantConfig, gatewayOrderId, receipt })
  -> { status: 'NOT_FOUND'|'PENDING'|'CLOSED', gatewayOrderId, captures: [{ gatewayPaymentId, amountPaise, refundedPaise, refundPendingPaise, currency, method, capturedAtUtc, offerIds }], checkoutPayload }
     // NOT_FOUND = the gateway answered that it has no order with this id or receipt; a time-out or a 5xx is an error, never NOT_FOUND
     // CLOSED = this ORDER can never be paid any more: its time is over AND its last attempt has ended (at some
     // gateways an attempt begun in time can still succeed later). A failed attempt alone is still PENDING.
     // captures = every one of them: some gateways can take money twice for one order.
     // Money that is only authorised is not a capture: the order counts as PENDING
     // refundedPaise = what went back already, also when somebody did it in the gateway's own dashboard;
     // offerIds = the gateway's own offers that made it cheaper: only for the log of AMOUNT_MISMATCH, never an excuse
     // refundPendingPaise = on its way back, and may still be rejected: no ticket, but not "the money is back" either
minOrderSeconds                               // the gateway's shortest order time
settleSeconds                                 // how long an attempt begun in time may still take
verifyWebhook({ tenantConfig, rawBody, headers }) -> { valid: true, eventId, gatewayOrderId, receipt, type }
  -> { valid: false, reason: 'NO_RAW_BODY'|'NO_SIGNATURE'|'SIGNATURE_MISMATCH'|'NOT_JSON' }   // for the log; the caller only hears 401
createRefund({ tenantConfig, gatewayOrderId, gatewayPaymentId, amountPaise, refundRef })
  -> { gatewayRefundId, gatewayPaymentId, amountPaise, status: 'PENDING'|'SUCCEEDED'|'FAILED' }   // the same reference again → the same refund
                                              // amountPaise = what is really sent: never more than is left of this payment
  -> { status: 'REFUNDED_OUTSIDE' }           // all of this payment went back another way: SETTLED_OUTSIDE
  -> 503 GATEWAY while another refund of it is on its way
fetchRefundStatus({ tenantConfig, gatewayOrderId, refundRef })
  -> the same, or { status: 'NOT_FOUND' }
```

**Automatic capture is required**, by the adapter on every order or as a setting of the account (Cashfree). Without it a gateway only blocks the customer's money and gives it back
when nobody captures it (D123).

One implementation file per provider. Nothing outside the adapter knows the
provider's field names. A gateway that is away, busy (429) or failing (5xx) is 503 `SERVICE_BUSY` with `GATEWAY`: whether the call arrived isn't known, so
whoever called asks again. A refusal or an answer we can't read is a `GatewayError` (500), which never holds a key or the gateway's own text, only its short code. All calls of one operation share `OUTBOUND_TIMEOUT_MS`. Amounts are numbers: a BIGINT
read from the database is text and is converted first.

## Cashfree (D130, API version 2026-01-01)
Measured in the sandbox with `npm run dev:cashfree-check` (order, payment, refund with our real code; keys from `services/booking/.env`, development only):
- **The order id is our receipt**, so asking twice gives 409 and we read the first order. Its amount and currency are compared before it is used.
- **An order lives at least 15 minutes** (400 below that), and an attempt begun in time may succeed for as long as the account's setting "TTL" says: 10 minutes at least. So `minOrderSeconds` = 900 and
  `settleSeconds` = 600, and a hold lives 28 minutes once payment starts (D136). **To set in every company's Cashfree dashboard:** TTL 10 minutes, no service fee and no offers (the amount would differ), no pre-authorisation.
  A success after the TTL is sent back by Cashfree itself.
- An order is CLOSED when it is paid or over **and** no attempt is open. A status word we don't know counts as open.
- **Calls are limited per account and minute** (production: order status 400, payments of an order 100, refund status 30). So an order nobody paid costs one call, and refunds aren't asked for an ordinary payment (the only one, in time) of the last 5 minutes.
- **A refund names the order, not the payment.** Cashfree picks the payment it goes back on. Ours name their payment in the note, and are counted for that one. Cashfree also sends duplicate
  payments back by itself, so the adapter reads the order's refunds **before** it sends: with two payments a refund for the one that is back already would be taken from the other. What is left is a refund of theirs made
  between our look and our call; `settle` logs a capture that gave back more than its amount at error level.
- The same refund reference twice is refused with a 400, not repeated. So the adapter looks the refund up before it sends and after a refusal.
- A webhook's id is a hash of its body: Cashfree's own id stands in a header that isn't signed.
- Webhook signature: base64 of HMAC-SHA256 with the account's secret key over the time header followed by the raw body, nothing between. One of their pages shows a dot; QBusto, which receives real webhooks, checks it without.
  The time header can be in seconds or milliseconds. We don't refuse an old one: a repeat has the same id and is only a reason to ask for the status.
- **Learned from QBusto's live problems:** connections stay open and are at most 24; an address the name server gave is used for up to 10 minutes when it fails to answer again; one time limit for all calls of an operation, and it really
  cancels them; every failed call is logged with one word for the cause (`dns`, `timeout`, `network`, `rate_limit`, `auth`, `http_4xx`, `http_5xx`, `unreadable`), its duration and our order id. Wrong keys are 503 for the customer,
  not a 500, and `auth` in the log. An offer switched on in the dashboard is the usual reason for a short payment, so its id is given along.
- **Not taken from QBusto, on purpose:** the made-up phone number for a buyer without one (the mobile number is needed to find a paid ticket, Q59) and the last ten digits of a foreign number (they are somebody else's). The payment form
  must ask for a 10-digit Indian mobile number.
- Ids are longer than a JavaScript number holds: always text. Order and refund ids are sent in lower case, because SQL Server gives a UUID back in capitals.

**In tests** `packages/booking-core/tests/fakeCashfree.js` plays Cashfree's side in memory: GitHub's tests have no internet account, and a lost answer or a double payment can't be ordered from the sandbox.

## Credentials
Per tenant, in `PaymentGatewayConfig`, secrets encrypted with AES-256-GCM.
No env-var fallback (a fallback is how money ends up in the wrong merchant
account). A payment keeps the config that took it (`Payment.PaymentGatewayConfigId`): its status, webhook and refund always use that one. So a
config with payments is deactivated and a new one added, never overwritten with another merchant. Admin UI is write-only for secrets.

**Which account (D123, D124):** every company has its own Cashfree account; a tenant can have several companies, each with its own PAN and bank account. A config names a `CompanyId`, or none = every company
of the tenant. The payment takes the one of show → cinema → company, else the one for all.
The one for all is only for a company that never had an account of its own in this environment: while a company's own account is deactivated or being replaced, it can't sell online, and its
money never goes to another merchant (D135).

At most one active config per tenant, company and environment (unique index); which environment is used is a setting of the installation, so a sandbox account can't take real
bookings by accident. While a webhook secret is being changed, the old and the new one are both accepted.

**Entering them (built, D135):** admin → Settings → Payment accounts, `/api/admin/payment-accounts` (backoffice.md → Payment accounts).
The environment is `PAYMENT_ENVIRONMENT` of the installation: `SANDBOX` or `PRODUCTION`, the same in the back office and the booking service,
required in production. `@cbp/common/gatewaySecrets` seals and opens the key for both services. Read a row with its `SECRET_COLUMNS`: models leave secret columns out.

## Flow

```
web app            booking service                     gateway
  │ POST /holds ─────▶ hold seats (price and tax fixed)
  │ POST /holds/:id/payment (Idempotency-Key)
  │                    Payment CREATED + hold extended
  │                    createOrder ──────────────────────▶
  │ ◀── payment id      Payment PENDING
  │ GET /payments/:id ─▶ checkoutPayload, while it can be paid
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
Built: `packages/booking-core/src/payment.js` (D136), tests in `payment.int.test.js`; `POST /api/booking/holds/:holdId/payment` and `GET /api/booking/payments/:paymentId`.
It asks for the hold's total only: the convenience fee comes when the client has said how much it is and what it counts for (Q9).

1. Transaction: shared lock on the show (still OPEN or CLOSED, and not over), then the hold by its owner **with an update lock** (`UPDLOCK`). It must be ACTIVE, not expired and still own all
   its seats, **also when a payment already exists**: nobody is sent to pay for a hold that has ended. **One exception: the hold is CONVERTED** → answer with its booking.
   Somebody who has paid and taps Pay again must see the ticket, not "hold expired". Then, in a new statement:
   - a live payment exists (CREATED or PENDING, or one with `CaptureSeenAtUtc` that isn't CAPTURED yet: money is there and `settle` is still trying; D128) → continue with that one, never a second, and with the buyer's details of now (somebody who corrects the mobile number must get the ticket under it; the order at the gateway keeps the first ones), as long as its order can still be paid (`OrderExpiresAtUtc`; after that 503 `SERVICE_BUSY` with `Retry-After` until
     `settle` has closed it, never a 409, which would be stored for the key (D128); the page goes on asking for its status). A filtered unique index on the hold guarantees it. The minimum time below is **not** asked here: a customer who comes back from the checkout continues the same order;
   - else store the buyer's details on the hold, extend it **and its `ShowSeat` rows** (booking-engine.md → While the customer pays), and only then insert `Payment` CREATED with the hold's `TotalPaise` and a
     `NextCheckAtUtc`: `ShowSeat` before `Payment` is the lock order of the confirm too, and a row without a next check would be forgotten if the process stops before step 2 (D128). For this **new** order there must be at least `minOrderSeconds + PAYMENT_SETTLE_SECONDS` and 30 seconds for the call itself left, else 409 `HOLD_EXPIRED`; when it is the show that ends too soon, 409 `SHOW_NOT_OPEN`, before anything is written.
     A company without an account in use gets 503 with reason `NO_PAYMENT_ACCOUNT`, and an error in the log.
     A failed attempt is tried again **in the same order**, which stays open until its time is over. Once an order is closed its hold is nearly over too and is never extended again, so the
     customer gets that 409 and holds the seats again, which is allowed because no payment is live (booking-engine.md → Hold, and the limit of two under While the customer pays).
2. **After the commit**, `createOrder` with `receipt = Payment.PublicId` and an expiry `PAYMENT_SETTLE_SECONDS` before the hold ends, or before the show ends if that is earlier. The customer is sent back to
   `/payment/<payment id>` on the web address they came from, by which the company was found; in production always with https. No lock is held while
   we wait for the gateway.
3. `UPDATE Payment SET Status = 'PENDING', GatewayOrderId = … WHERE Status = 'CREATED'`.

If the process stops between 2 and 3, asking again calls `createOrder` with the same receipt; the adapter must then return the same order. The
webhook carries the receipt too, so such a payment is found even without its order id. Several gateways make a second order for the same receipt: their adapter looks the order up by
receipt first, and step 2 runs for one request at a time per payment: step 1 sets
`Payment.OrderRequestedAtUtc` with a compare-and-set, and while that is younger than `OUTBOUND_TIMEOUT_MS` (plus 5 s) and no order is stored, a second request gets
**503 `SERVICE_BUSY` with `Retry-After`**. Not a 409: a 4xx is stored for its `Idempotency-Key`, and the page would get "in progress" for 24 hours.

**With the idempotency code** this is the one flow that writes before its answer is stored, because the gateway may not be called inside a transaction: step 1 runs in its own
transaction and may be repeated safely, step 2 has none, and step 3 is a transaction of its own **before** `respondIdempotent`, which then only stores the answer. **Step 3 uses `withDetachedTransaction`**: `withTransaction` refuses to start when the customer has gone, and the order id would be
lost. The same for every `settle` inside a request. (If the customer's
connection drops during step 2 the key is released at once, and `respondIdempotent` would refuse and roll the order id back with it.) When step 3 changes 0 rows (another
request, or the webhook, was first), read the payment again and answer for the **stored** order, never for our own; no longer PENDING → 409 `HOLD_EXPIRED`, with nothing to pay.
**The answer to the POST is only the payment's id** (or the booking's, when the hold is paid already). The checkout data comes from `GET /payments/:id`, which asks `fetchOrderStatus` and gives it only while the order can be paid and the hold is ACTIVE. A stored
answer with a checkout in it could send somebody to pay for a hold that was released. It is null when the gateway was asked less than 3 seconds ago, or didn't answer: the page asks again.
`state` is all the page needs: `WAITING` (not paid yet), `PROCESSING` (money is there, the ticket is being made), `BOOKED`, `REFUND_DUE`, `ENDED` (not paid, and it can't be any more). An order of ours that lost this race is unknown to the customer, and `settle` finds it by receipt if it is ever paid.

**When no order can be made** (D136):
- The gateway is away → 503 `GATEWAY`; the payment waits, and the same or a new request tries again. The default times leave more than 2 minutes for that.
- Too little time is left for an order, or its account was taken out of use → the payment is closed and the seats are free at once, then 409 `HOLD_EXPIRED`. Nobody had been sent to pay.
- The gateway refuses the order (a name or an email it won't take) → the same, with 422 `PAYMENT_REFUSED`.
- A start whose order was never made doesn't count towards the two per session and show.
- An order that turns up after all is still found by the job.
- Giving up closes only a payment that has no order. When another request made the order meanwhile, that payment goes on (D139).

At boot: `PAYMENT_WINDOW_SECONDS − PAYMENT_SETTLE_SECONDS` must be at least the adapter's `minOrderSeconds`, 30 seconds for the call and twice the time a request may be making the order (twice `OUTBOUND_TIMEOUT_MS`, because it looks first, + 5 s), or the service doesn't start.

**The gateway's limit** (400 questions a minute per account): waiting customers get at most 200 a minute per account and process, a payment that was never asked about up to 300; the rest is for new orders and the jobs.
Over that the answer is what we have stored, without a checkout, and the page asks again. One guest may ask 60 times a minute, and the customers of one address together
use at most 100 of the 200 (D139): one visitor with many sessions can't take them all, and a phone network with many customers behind one address still works. The first question of a payment isn't held against its address.

### One capture, one outcome: `settle(payment, facts)`
Built: `packages/booking-core/src/settle.js` (D133), tests in `settle.int.test.js`. It has transactions of its own, so it is never called inside one.

The only way to CAPTURED. The status check after the redirect, the webhook and the reconciliation job all call it with what the **gateway** said.

**The captures are sorted first**, the same way in every process (D128): exactly the right amount and currency with nothing refunded before the others, then the oldest, then the lowest `gatewayPaymentId`.

0. Captured → **first note it**, in a statement of its own: `CaptureSeenAtUtc`, `GatewayPaymentId`, `CapturedPaise`, `CapturedCurrency` and the order id, where none was noted yet,
   and `NextCheckAtUtc` = now where it is empty: after 72 hours it is, and the database refuses money without a next check (D132).
   Whatever goes wrong after this, we know that there is money. **Then read the noted capture back**, in a new statement: it is the *primary* one, and steps 2 and 3 judge only that one, never the one in our own
   memory. Another process may have noted a different capture first, and a short payment would get a ticket on the strength of the other one (D128).
1. No capture: the order is still open → change nothing (a UPI payment may take minutes, and one failed attempt isn't the end). The order is closed →
   CREATED/PENDING → EXPIRED (its time is over, or the gateway doesn't know it) or FAILED, and its hold is released (booking-engine.md → Release), so the seats are free without waiting for the hold's end (D130).
   Where money is noted but the gateway shows none, nothing is closed: it counts as a failed try.
2. Captured, nothing of it refunded or on its way back, and the amount and currency are exactly right → **transaction A**: the confirm (booking-engine.md → Confirm), whose last step sets CAPTURED and
   BOOKED. From **any** earlier status, FAILED and EXPIRED included.
3. The confirm answers with one of its named reasons, or the amount is wrong → A has rolled back, then **transaction B**:
   `UPDATE Payment SET Status = 'CAPTURED', Outcome = 'REFUND_DUE', OutcomeReason = … WHERE Id AND Status <> 'CAPTURED'` and, only with 1 row, insert
   `Refund` for the **captured** amount, less `refundedPaise`. B also ends the hold if it is still ACTIVE: its order is paid, so nobody can pay for it again.
   **Money that went back already**, judged before the amount (somebody refunded it in the gateway's dashboard while our confirm kept failing) never becomes a ticket: reason `REFUNDED_OUTSIDE`. Refunded in full → the
   `Refund` row is written as SETTLED_OUTSIDE at once and nothing is sent. Only **on its way back** (`refundPendingPaise`) → a normal PENDING `Refund`: `createRefund` waits until the other one is decided (D130).
4. 0 rows in A or B → it is settled already: read that result.
5. **This step runs before 2 and 3** (D133): after them a payment older than 72 hours has no next check, and a stop in between would forget the second capture.
   **Every capture counts, in every call of `settle`**, also when the payment was CAPTURED long ago (D128). A capture whose `GatewayPaymentId` isn't the noted one is a second payment on the same order. It gets a `Payment` row of its own (`DuplicateOfId` = the first
   one, CAPTURED, `REFUND_DUE`, reason `DUPLICATE_CAPTURE`) and its `Refund`, in one transaction, by the same rule as in step 3: less `refundedPaise`, and SETTLED_OUTSIDE when nothing is left. `(TenantId, Provider, GatewayPaymentId)` is unique, so it happens once.

- **A crash anywhere** leaves the payment not captured on our side. The webhook or the job runs `settle` again, and it ends the same way once.
- **A second payment for one hold** (a slow UPI payment after a new try): the first to settle gets the booking, the other `ALREADY_BOOKED` and its
  money back.
- The currency is fixed when the payment starts. It is always INR for now (D136): prices, tax and Cashfree accounts are Indian. For another country it has to come from the cinema, and must have two decimals (D128).
- Starting payments is limited per session and per IP address, like holds.
- **An unexpected error** in any step: the other steps still run, then `FailedTries` goes up, the next check is at most a minute away and `settle` throws. The caller asks again, and must not empty the next check
  or set `ProcessedAtUtc` after a throw. A payment that another process settled meanwhile hasn't failed.
- Facts that no adapter may send (an unknown status, a capture without amount, currency or refund amounts) are refused before anything is decided.
- The money of a ticket goes back in the gateway's dashboard → the ticket stays, and it is logged at error level.
- `AMOUNT_MISMATCH` is refunded and logged at error level for staff. Never a ticket for a short payment. (Switch off gateway-side offers in the
  merchant dashboard.)
- The browser's redirect is only a hint to ask the gateway. `GET /payments/:id` doesn't ask once the payment is CAPTURED, and at most every 3 seconds before.

### Webhook
Built (D137): `packages/booking-core/src/webhooks.js`, the route in `services/booking/src/http/webhooks.js`, tests in `payment.int.test.js` and `webhooks.test.js`.
- **Nothing to set up at the gateway:** every order carries its own notify address, `https://<the company's web address>/api/booking/webhooks/cashfree/<public id of the account>`. That address must be reachable from the internet, through the same proxy as the web app.
  In production it is always https. A developer's machine on http sends none: there the status check and the job find out.
- `POST /api/booking/webhooks/:provider/:configId` (the public id of the `PaymentGatewayConfig`; it names the company too), with `express.raw({ type: '*/*', limit: '256kb' })` **before** `express.json()` (without `type`, Express leaves a JSON body
  unread and every signature fails, D128); the signature is checked with **that account's**
  secret in constant time. After a change of merchant account the old payments are still signed with the old secret, and their address still names the old config. A bad signature is 401, logged, and not stored: anybody could fill the table.
- Store `PaymentWebhookEvent` (unique on company, provider and event id; ids and type only, not the body, which holds contact details), **answer 200 at once**, then run `settle` and set `ProcessedAtUtc`.
  Gateways want an answer within seconds and switch a slow webhook off. If the process stops in between, the job takes over after 20 seconds.
- **A repeated event is skipped only when `ProcessedAtUtc` is set.** Otherwise it is processed again: the first run may have crashed.
- Always 200 once stored. A failure is logged and left for the job.
- The route has its own limit per IP address, **in front of the raw body**, and a body limit of 256 KB, because it is mounted before the general ones and before the limit of requests in flight per address: a gateway sends
  the webhooks of all companies from a few addresses. So bad signatures are limited strictly, and good ones only against a flood (D128).
- `settle` after the answer runs on its own (`withDetachedTransaction`, not tied to the request that has ended), and stopping the service waits for it (D128). At most 10 at once in one process and 4 of one company; the others are answered and wait for the job.
- An unknown config id gets the same 401 as a bad signature.
- Events that aren't about a payment are stored and marked processed. Processed events are deleted after 90 days.
- A message about an order whose refund is on its way also has `sendRefunds` ask now instead of after its long gap.
- The account is looked up by its public id, provider and this installation's `PAYMENT_ENVIRONMENT`, also when it isn't used for new payments any more or its company is suspended.
- Unknown order (also one of another account) → stored, marked processed, 200, logged at error level. The tenant is never guessed.
- A message that says money was taken while the gateway's own answer doesn't show it yet stays open: the job asks again.
- At most 50 messages of one account a minute ask the gateway in one process, so that customers and the other jobs aren't refused; the others wait for the job.
- At most 50 messages are being received at once, 25 from one address, and a body has 5 seconds to come. Senders who announce bodies and never send them can't take the places of customers.
- Refused messages: 60 a minute per address and account; whatever isn't an account id counts as one account, and one address gets 600 over all of them (D139).
- A refused message is logged with the company and the account when the account exists: a wrong key has to be found.
- What the event says is only a reason to look: `settle` gets its facts from `fetchOrderStatus`.

### Reconciliation job (`reconcilePayments`, every 30 s)
Built: `packages/booking-core/src/paymentJobs.js` (D136).
- Webhook events stored but not processed for more than 20 seconds have a job of their own, `finishWebhooks`, also every 30 s (D137): `settle` again, with gaps as long as the event is old and at least a minute, for 24 h; after that the payment's own checks below go on.
- Payments that aren't CAPTURED, **FAILED and EXPIRED included**, are asked at the gateway at 3 min, **always once 10 seconds after the order's end** (so a payment made
  at the last moment still finds its hold, which lives 2 minutes longer), then with growing gaps, until 72 h after they were created (`NextCheckAtUtc`,
  filtered index).
- **A payment with `CaptureSeenAtUtc` never ages out.** It is tried until it is settled; from the fifth failure on every try is logged at error level, and staff see it in the
  list of payments that need attention (`FailedTries` 5 or more and still to be checked, D141). Once it is settled, `FailedTries` and `LastError` start again from nothing and it leaves the list.
- A payment is taken with a compare-and-set that moves `NextCheckAtUtc` forward by `OUTBOUND_TIMEOUT_MS` + 30 s **before** the call, so two workers never ask about the same one, and the gateway is called with no transaction open.
- **Every CAPTURED gateway payment is asked twice more, whatever its outcome** (D123; booked or refund due): when its order ends and after 72 hours. A second capture on the same order can arrive late and its webhook can get lost.
  These second looks come last, and at most 15 a minute per account and process are made; the others wait a minute, without counting as a failed try (D139). After a rush hundreds are due at once, and the gateway
  answers only 30 questions a minute about refunds.
- At most 10 payments at once and 4 per company, the orders nearest to their end first, and the next one is taken as soon as one is done: one slow gateway must not delay the check that saves another customer's late payment.
  A run takes rows for 25 seconds at most. There is no job lock: two services may both work, and the compare-and-set gives each payment to one of them.
- Only payments of accounts of this installation's `PAYMENT_ENVIRONMENT`: a copy of the real database on a test server never touches real money.
- The gaps after the order's end: every minute while the payment is open and its hold still lives, the last time 45 seconds before that ends, because a slow UPI payment is still in time for its ticket then.
  After that as long as has passed since the order's end, at least a minute and at most 6 hours. A last look the gateway didn't answer is tried for 7 days; a payment whose order was never made is closed then.
- Still CREATED after 15 min and the gateway says `NOT_FOUND` (asked by receipt) → EXPIRED. An order found by its receipt → its id is stored and CREATED becomes PENDING (D128).
- The job finds its rows across companies, then does each one in a transaction of **that** company, so row-level security works as in a request. It and `sendRefunds` also run for a
  company that is suspended, as does the webhook: money already taken must still end as a booking or a refund.

## Refunds (D8, D107)
- **Only for money that got no ticket.** A confirmed booking is never refunded here, whoever cancels it: the customer goes to the box office.
- The `Refund` row is made in transaction B, for the captured amount less what the gateway already gave back (`settle`, steps 3 and 5). **One per payment** (unique index on `PaymentId`), so there is no sum of
  earlier refunds to get wrong.

| Status | Next |
| --- | --- |
| PENDING | the job sends it: `createRefund` with `refundRef` = `PublicId` and `Attempt` (`…-1`) |
| SENT | the job asks `fetchRefundStatus` until it is final |
| SUCCEEDED | done, final |
| FAILED | the gateway has cancelled or rejected it; logged at error level and listed for staff; "try again" (`Refunds:edit`, audited) puts it back to PENDING |
| SETTLED_OUTSIDE | final: the money went back another way (card closed, paid by hand, refunded in the dashboard). Staff say so with a reference (`Refunds:edit`, audited), **only from FAILED, with a compare-and-set**: a PENDING or SENT refund may be on its way, and the customer would be paid twice. Or `settle` found it |

- The job (`sendRefunds`, every 1 min) takes both PENDING and SENT, so **a crash before or during sending loses nothing**. A row is taken with a compare-and-set
  on `NextAttemptAtUtc`, moved forward by more than `OUTBOUND_TIMEOUT_MS` so no second worker sends it meanwhile, and growing gaps follow a failure (1, 2, 4 … minutes, 6 hours at most).
  Built with the job above and by the same rules: calls at once, no job lock, this environment only.
  One the gateway keeps refusing or not answering stays PENDING or SENT and is still tried; from the fifth failed try on staff see it in the list of refunds that need attention (D141). They can't decide about it: it may still go out, and the customer would be paid twice.
- The two decisions of staff are in `staffRefunds.js` (D141; endpoints: backoffice.md → Bookings and refunds). Each names the attempt it was made for, so a second click or a second person changes nothing (409).
  "Try again" is refused for an account of the other `PAYMENT_ENVIRONMENT`: the job here would never send it.
- Staff restricted to cinemas see and retry only refunds of shows in their cinemas (refund → payment → hold → show), else 404.
- A lost answer from the gateway is sent again with the same `refundRef`, which the gateway must treat as the same refund. An adapter whose gateway can't do
  that has to look the refund up by reference before it sends, and "already refunded" is never FAILED: the refund is looked up on the payment and its id stored (D128). "Try again" raises `Attempt`, and so uses a new reference, only after the gateway
  confirmed that the old one failed.

## Partner and POS payments
They take the money themselves. Confirm writes a `Payment` directly as CAPTURED and BOOKED, with `Provider` `PARTNER` or `OFFLINE`, their reference and, at the
box office, the `PaymentModeId` from the client's own list. No gateway call and never a `Refund`.

## Free bookings
A voucher that covers the whole price (D142): starting the payment confirms the hold in one step and answers with the booking and no payment. No gateway, no account, no `Payment` row.
Without a voucher a total of 0 is refused at the hold.

## Vouchers and refunds
`Payment.AmountPaise` is the hold's total less its discount, and that is what the gateway is asked for and what a capture is compared with. A refund is what was captured, so a customer never
gets back more than they paid. Paid but no ticket: the money goes back and the voucher can be used again (booking-engine.md → Vouchers).

## Rules for the payment tables (D123, D132)
Built: `202612301100-payments`. The database itself refuses what must never be stored, tested in `packages/booking-core/tests/paymentTables.int.test.js`:
- captured without an outcome, an outcome without a capture, BOOKED without a booking, REFUND_DUE without a reason;
- BOOKED with another amount or currency than asked, and two payments for one booking;
- a noted capture without its amount, currency, order or payment id;
- a payment that is still open, or has a noted capture and isn't settled, without a next check: no job would find it again;
- a duplicate capture that doesn't name another payment of the same hold;
- a ticket of another hold, a second refund of one payment, and a refund for a payment that got its ticket or has no money;
- a gateway secret that isn't sealed.

Not in the database, so the code that follows has to do it and test it:
- REFUND_DUE always has its `Refund` row (one transaction of `settle`), for no more than was captured.
- The next check of a closed payment is emptied only after its 72 hours, and only while no capture is noted; a payment that is still open then stays checked, at the longest gap.
- Closing an order releases the hold before it changes `Payment` (lock order), and only where no capture is noted.
- `Method` is cut to 30 characters and isn't part of noting the capture. A webhook's receipt is compared only when it is a UUID; its order is looked up with `DuplicateOfId IS NULL`.
- The updates of a refund compare `Attempt` too: a late "failed" of the first attempt must not touch the second.
- The account belongs to the show's company, or to all, and to the environment of the installation.
- An event that needs no work is stored with `NextTryAtUtc` NULL.

Also:
- A `Refund` that is SETTLED_OUTSIDE from the start (all of it went back already) has the whole captured amount.
- Amounts are compared **in SQL**. BIGINT arrives as text in JavaScript, so a right payment could look wrong there and be refunded.
- `CreatedAtUtc` is needed: the 72-hour rule counts from it.
- `Payment` and `Refund` also have `UpdatedAtUtc`, `LastError` and `FailedTries`; `Payment` has `LastCheckedAtUtc` (the 3 seconds between two questions of `GET /payments/:id` must hold over several processes);
  `Refund` has `CompletedAtUtc`, `SettledOutsideRef` and `SettledOutsideBy`; the key of the QR code needs no column (D131).
- An amount off the ticket (a voucher, D142) has its own column, `DiscountPaise`: the hold's total is `AmountPaise + DiscountPaise`.
- The gateway's ids have a binary collation, like `PartnerRef`: they differ in upper and lower case.
- **Contact details** (`SeatHold.CustomerName`, `CustomerMobile`, `CustomerEmail`) are blanked 30 days after a hold ended without a booking (job `blankHoldContacts`, D140). They stay while money is open, because staff may have to call:
  a payment that is CREATED or PENDING, a capture that was seen but not settled, a REFUND_DUE whose refund isn't SUCCEEDED or SETTLED_OUTSIDE.

## How gateway secrets are stored (D128)
`@cbp/common/secretBox`: `createSecretBox(env)` gives `seal(text, place)` and `open(sealed, place)`, with `place = { table, tenantId, column, rowId? }`.
- The place is bound in as additional data: a value copied to another company, row or column can't be read.
- `gcm2:<key id>:…` names its key. To change the key: put the old one in `CREDENTIALS_ENCRYPTION_OLD_KEYS`, set the new `CREDENTIALS_ENCRYPTION_KEY`, seal the stored secrets again, then remove the old one.
- No key, or text that isn't sealed, is an error. Nothing is ever stored or read as plain text.

## Tests
- Signature good, bad, missing; a repeated event; an event repeated after a crash before `ProcessedAtUtc`; events out of order.
- `settle` from 3 paths at once → one booking. FAILED, then captured → a booking while the hold lives, else a refund.
- Two payments captured for one hold → one booking, one refund. Two captures on **one order** → the same.
- A booking that keeps failing with an unexpected error → still tried after 72 h, and visible to staff.
- A failed attempt, then success on the same order → a booking; a UPI payment still open at the redirect stays PENDING.
- The company changes its merchant account → an earlier payment is still refunded from the old one.
- Stop the process after every single step (order created, captured at the gateway, A rolled back, refund sent) → running again ends as one booking or one refund.
- Refunded in the dashboard before our confirm worked → no booking, and nothing is refunded twice. Only authorised → still open.
- Back from the checkout with little time left → the same order. Pay again after the booking was made → the booking. The same key while the order is being made → 503, then the payment.
- The order ends while an attempt is running and it succeeds → a booking while the hold lives, else a refund.
- The show is over when the payment is seen → refund. One gateway answers slowly → payments of other companies are still checked in time.
- First capture ends as a refund, then a second capture whose webhook is lost → the later check finds it: two refunds, one per capture. Staff settle a PENDING or SENT refund by hand → refused.
- Hold, start a payment, release, again and again → the third start is refused.
- Two captures on one order, one short and one right, seen by two processes in a different order → one booking for the right one, a refund for the short one.
- Already CAPTURED, then a second capture → its refund, however `settle` is called.
- Wrong amount, too low and too high → refund of what was captured, no booking.
- The customer's connection drops while the order is being made → the order id is still saved. Two starts at once → one order.
- Continuing a payment whose hold was released or taken over → 409, no checkout.
- Lost webhook → the job confirms. Seats gone → one automatic full refund. Refund job on two workers → one refund at the gateway.
