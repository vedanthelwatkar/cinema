# API conventions

## URLs
- Prefix per service: `/api/booking`, `/api/admin`, `/api/inventory`, `/api/reports`,
  `/api/partner/v1`.
- Plural nouns, kebab-case: `/api/admin/seat-categories/:id`.
- Sub-resources for tabs/children: `/api/admin/movies/:id/credits`.
- Actions that aren't CRUD: `POST /shows/:id/open`, `POST /holds/:id/confirm`.
- Public ids: UUID `publicId` for bookings, holds, payments, refunds. Integer ids
  are fine for admin masters (tenant-scoped, 404 across tenants).

## JSON
- camelCase in JSON (`startsAtUtc`, `totalPaise`); models map PascalCase columns.
- Money: integer paise, field name ends in `Paise`.
- Times: ISO-8601 UTC (`2026-12-04T10:15:30.000Z`), field ends in `Utc`.
  Business dates: `YYYY-MM-DD`, field `businessDate`.
- Rates: basis points, field ends in `Bp`.

## Middleware order (every service)
```
requestId → helmet → cors → Cache-Control: no-store → /health, /health/ready
→ concurrency gate (503 past MAX_IN_FLIGHT_REQUESTS) → request deadline signal → (webhooks: own limiter, raw body)
→ concurrency gate per address (MAX_IN_FLIGHT_PER_IP) → rateLimit (before any body is parsed) → express.json(limit) → hpp → authenticate → tenantContext → authorize(module, action)
→ validate({ params, query, body }) → idempotency (where required)
→ controller → service (inside withTransaction for tenant data)
→ errorHandler
```
**Controller** means the route handler (D64): auth and platform have `controllers/` modules;
everywhere else the handler is the inline function in the route table or router, and it does
only what a controller does: pass `req.ctx`, params, query and body to **one** service call and
send its result with the status (streaming a file the service resolved counts as sending). No rule, query or branching on data lives in a handler; a
handler that needs more becomes a service function.
Overload answers are 503 `SERVICE_BUSY` with `Retry-After` and `details.reason`: `IN_FLIGHT`
(the process is at its limit), `DB_POOL` (no connection within `DB_POOL_ACQUIRE_MS`) or
`DEADLOCK` (the database rolled this request back to let another one finish), `ENCODING` (all
image-encoding slots busy), `HASH_QUEUE` (too many passwords being checked at once),
`GATEWAY` (the payment gateway is away or busy; D130), `PAYMENT_IN_PROGRESS` (this payment is being prepared, or has just ended and is being checked) and `NO_PAYMENT_ACCOUNT` (the cinema's company has no payment account in use; D136), `HOLD_IN_PROGRESS` (one guest sent several holds for a show at the same moment, or other guests of the same address are
holding seats of it right now; D128), `DB_UNAVAILABLE` (no connection to the database could be made: it is down, restarting or refuses our login) or
`DEADLINE` (the request is older than `HTTP_REQUEST_TIMEOUT_MS` when it would start a new
transaction). Nothing was written by the step that refused, so the request can be retried with
the same `Idempotency-Key` (D59).

JSON bodies are limited to 100 KB; `buildApp({ jsonLimits })` raises it for named paths only
(backoffice: the seat layout draft, 300 KB).

## Errors
```json
{ "error": { "code": "SEATS_UNAVAILABLE", "message": "One or more seats are no longer available.",
             "details": { "seats": [{ "seatId": 1203, "label": "C7" }] }, "requestId": "req_7f3c…" } }
```

| HTTP | When | Codes |
| --- | --- | --- |
| 400 | validation | `VALIDATION_ERROR` (details = field errors) |
| 401 | no/invalid credentials | `UNAUTHENTICATED` |
| 403 | authenticated but not permitted (same tenant) | `FORBIDDEN`, `ACCOUNT_INACTIVE` |
| 404 | missing **or other tenant's** | `NOT_FOUND` |
| 409 | state conflict | `CONFLICT` (with `details.reason`, below), `DUPLICATE` (`details.field`), `STALE_WRITE`, `IDEMPOTENCY_KEY_REUSED`, `IDEMPOTENCY_IN_PROGRESS`, `IDEMPOTENCY_RESPONSE_UNAVAILABLE`; Week 4+: `SEATS_UNAVAILABLE`, `SHOW_NOT_OPEN`, `HOLD_EXPIRED`, `PRICE_MISMATCH`, `SHOW_OVERLAP`, `INSUFFICIENT_STOCK` |
| 413 | body or upload too large | `PAYLOAD_TOO_LARGE` |
| 415 | upload type not allowed or not decodable | `UNSUPPORTED_MEDIA_TYPE` |
| 422 | valid shape, broken business rule | `UNPROCESSABLE` (`details.reason` = the tax calculator code, e.g. `NO_GST_SLAB`, `PRICE_BELOW_CHARGES`; `TAX_NOT_CONFIGURED` / `BAD_TAX_RESULT` from the tax provider; `REBATE_NOT_CONFIGURED` for a past-bookings correction with no rebate procedure; `PRICES_MISSING` / `TAX_REFUSED` when a show on sale would have a category without a price or with one that can't be taxed, both with `details.categories`); `COUPLE_SEATS` when only part of a couple seat is asked for, `ZERO_TOTAL` when nothing would be left to pay, `TAX_UNAVAILABLE` when the tax of a hold can't be worked out (the reason is logged) (Week 5); `PAYMENT_REFUSED` when the gateway takes no payment with the buyer's details, and the seats are free again (D136); `CANCELLATION_WINDOW_CLOSED`; `VOUCHER_INVALID` for a voucher code that can't be used, with `details.reason` `NOT_FOUND` (also switched off or not started), `EXPIRED`, `NOT_FOR_BOOKING`, `MIN_ORDER`, `USED_UP` or `CUSTOMER_LIMIT` (D142) |
| 429 | rate limited, or a login that must wait (D96); `Retry-After` in seconds | `RATE_LIMITED` |
| 503 | temporarily over capacity, retry shortly | `SERVICE_BUSY` (`details.reason`: `IN_FLIGHT`, `DB_POOL`, `DEADLINE`, `DEADLOCK`, `ENCODING`, `HASH_QUEUE`, `DB_UNAVAILABLE`, `HOLD_IN_PROGRESS`, `GATEWAY`, `PAYMENT_IN_PROGRESS`, `NO_PAYMENT_ACCOUNT`, `VOUCHER_IN_USE`) |
| 500 | bug; a required-key route that never stored its answer (test builds only) | `INTERNAL` (message generic; details only in logs), `IDEMPOTENCY_NOT_FINALISED` |

`CLIENT_CLOSED` is logged when the client hangs up first; it is never sent (A5.2).

`CONFLICT` reasons (`details.reason`; the frontends switch on it):

| Reason | When |
| --- | --- |
| `IN_USE` | deactivating a master, role or seat category something active still uses (`details.usedBy`); deactivating a cinema, screen or film, or changing a cinema's state, time zone or day start, while a show that isn't cancelled or over uses it; taking a language, format or sound off a film while an open or closed show that isn't over uses it (D111) |
| `HAS_BOOKINGS` | taking a show off sale that ever had a booking; cancelling one with confirmed bookings without `cancelBookings: true` (`details.bookings`; D117, D121) |
| `CHANNEL_CLOSED`, `PAYMENT_IN_PROGRESS` | a hold on a channel that may not sell the show; replacing a hold whose payment is running, or asking to hold it longer (Week 5, D124) |
| `EXTENSION_LIMIT` | a hold was made longer as often as its owner may (D124) |
| `HELD_TOO_LONG` | a guest has held seats of this show for two hold times in the last hour (D123), or started to pay for two holds of it (D136) |
| `TOO_MANY_HELD` | a guest, or the guests of one IP address in a show, would hold too many seats at once (Week 5) |
| `QUOTA`, `NOT_OPEN_YET` | with code `SEATS_UNAVAILABLE`: the channel's share of a seat category is used up; the category opens later on this channel (`details.categories`: `seatCategoryId`, `opensAtUtc`). Without a reason, `details.seats` lists the seats that are gone |
| `NOT_DRAFT` | changing or opening a show that isn't a draft |
| `SHOW_STARTED` | opening a show whose start has passed |
| `NOT_ALLOWED_NOW` | opening a show whose language, format, sound or release date the film or the screen no longer allows (`details.problems`: `field`, `message`) |
| `SHOW_CANCELLED` | cancelling a show that is already cancelled |
| `SHOW_ENDED` | cancelling an opened show, or taking it off sale, more than 24 hours after its end (D111) |
| `SEATS_SOLD` | taking a show off sale while somebody is buying a seat; holds that ran out don't count |
| `REF_INACTIVE` | a write or reactivation names a referenced row that is inactive |
| `ACCOUNT_EXISTS` | adding or activating a payment account while another one is in use for the same company, or for all |
| `OTHER_ENVIRONMENT` | activating a test account where real payments are taken, or the other way round; trying a refund of such an account again (D141) |
| `REFUND_CHANGED` | deciding about a refund that is no longer FAILED, or has had another attempt since it was read (D141) |
| `SHARED_CODE` | generating codes for a voucher that has one code for everybody (D142) |
| `SYSTEM_ROW` | deactivating a system row (seeded sales channel) |
| `LAST_ADMIN` | the change would leave the tenant without an active `tenant_admin` |
| `NO_LAYOUT` | blocking seats on a screen with no published layout; opening a show on a date without one |
| `OVERLAP` | a seat block overlaps an active one; a tax version or show-tax rule starts on or before the current one |
| `SEATS_BOOKED` | blocking seats that are booked in that time, in an open show or one closed before its start (`details.seats`, `details.shows`: `id`, `startsAtUtc`) |
| `ACTIVE_BLOCKS` | publishing a layout without a seat that is blocked in its time (`details.seats`: labels) |
| `COUPLE_HALF_BLOCKED` | publishing a layout where only one half of a couple would be blocked (`details.seats`: the halves without the block) |
| `BLOCKED_SEATS_MOVED` | publishing a layout where blocked seats, or seats with a channel rule, are at another place (`details.moved`: `label`, `from`, `to`); send exactly those labels as `confirmMovedBlocks` |
| `NOT_LATEST` / `IN_EFFECT` / `SHOWS_EXIST` / `SEATS_USED` | taking back a layout version that isn't the latest / is already in use / is used by a show / has seats that were ever blocked, carried copies aside (D87, D92) |
| `DRAFT_EXISTS` | a second draft tax policy for the same scope; taking back a layout version while the screen has a draft |
| `BACKDATED` | a tax version or show-tax rule that starts in the past |
| `BASIS_CHANGE` | publishing a tax version whose date basis (SHOW/SALE) differs from the current one (D46) |
| `PUBLISHED` | editing or discarding a published tax version |
| `PUBLISH_BLOCKED` | GST slabs leave a gap or overlap, or LBET is incomplete (`details.problems`) |
| `RELEASED` / `ENDED` | releasing a seat block that was already released / has ended (a bulk release answers `RELEASED` for both, with `details.blockIds`) |

Error codes are constants in `@cbp/common/errors` (`packages/common/src/errors/codes.js`); the
frontends switch on `code` (and `details.reason`), never on `message`. The OpenAPI `ErrorBody`
schema lists the codes as an enum generated from that file, so the generated clients carry them.
`packages/common/tests/errorCodes.docs.test.js` fails when a code or a `reason` literal in a
service is missing from these tables.

## Pagination
`?page=1&pageSize=25` (max 100) → `{ items, page, pageSize, total }`. `page × pageSize` may not
exceed 10 000 (400 otherwise, A5.6): SQL Server reads and discards every skipped row, so deep
offsets are refused rather than paid for.
For append-only or very large lists (seat status history, ledger, logs) use keyset (A49):
`?pageSize=25&cursor=<opaque>` → `{ items, pageSize, nextCursor }`; pass `nextCursor` back as
`cursor` until it is `null`. The cursor is the last row's (time, id), base64url; no total is
counted (`cursorQuery`/`encodeCursor` in `@cbp/common/pagination`).

Sorting: `?sort=name` or `?sort=-createdAt`, mapped through an allow-list per endpoint.

## Idempotency
Required (`Idempotency-Key` header, UUID) on: holds, release, payment create,
confirm, cancel, refunds, partner POSTs, POS sales, GRN/transfer/adjustment
approve. Other endpoints (all of backoffice today) ignore the header: there, a repeated edit is
stopped by the `rowVersion` (409 `STALE_WRITE`) and a repeated create by the unique name or code.

Implementation (`@cbp/common/idempotency`), modelled on a proven pattern:
1. `requestHash = sha256(method + path + canonicalJson(body))` (key order ignored; dates and
   buffers hash by value through their `toJSON`, undefined keys are omitted as in JSON).
2. Insert `IdempotencyKey (TenantId, PrincipalKey, Scope=route, Key, RequestHash,
   Status='IN_PROGRESS', ExpiresAtUtc=+24h)` in its own short transaction.
   - UQ violation → read the existing row:
     - expired, or IN_PROGRESS for longer than `IDEMPOTENCY_STALE_SECONDS` (default 300 s,
       "abandoned") → compare-and-set delete (`… AND (expired OR (IN_PROGRESS AND stale))`,
       with a locking read), then re-read and decide again. At most 3 attempts, then 409
       `IDEMPOTENCY_IN_PROGRESS`; never an unbounded loop.
     - different hash → 409 `IDEMPOTENCY_KEY_REUSED`.
     - same hash + DONE → replay stored status + body, header `Idempotent-Replayed: true`.
     - same hash + IN_PROGRESS → 409 `IDEMPOTENCY_IN_PROGRESS` (client retries later).
   Two concurrent requests with one key: the second INSERT waits on the first's key
   lock and then hits the constraint, so exactly one handler runs.
3. Run the handler. Write handlers call `respondIdempotent(req, res, status, fn)`. Its
   business transaction first takes an update lock on the key row (it must still be
   IN_PROGRESS and ours, or the handler is refused with 409 `IDEMPOTENCY_IN_PROGRESS`
   because a retry has reclaimed the key). It then stores response + DONE in the
   **same transaction** as the business write. While that transaction is open, a retry's
   reclaim DELETE waits on the lock, then finds DONE and replays, so the handler never runs twice.
   **Every write route uses `respondIdempotent`.** The finish-handler fallback below is for
   optional-key routes only. On a required-key route, a 2xx that did not go through
   `respondIdempotent` is logged at error level with the route; under `NODE_ENV=test`
   the request fails with 500 `IDEMPOTENCY_NOT_FINALISED` (standard error body with
   `requestId`), whether it answered with `res.json`, `res.send` or `res.end` (A33), so the
   route's own tests catch it.
   Fallback (optional-key routes, and errors on any route): the response is finalised when
   the handler ends it and **before** it is sent (a wrapped `res.end`), so an immediate retry
   never races the write. It runs in a transaction of its own, never one the handler still
   has open (A4.20: that one may roll back after the answer), and outside the request deadline.
   A 2xx/4xx is stored as DONE; a 5xx deletes the row (only while still IN_PROGRESS) so the
   client can retry, and is sent after at most 2 s even if the delete is slow (A52; the delete
   goes on, and stale reclaim covers it if it never lands). A 204 replays as an empty 204. The
   first answer wins: if the handler answers again or throws after answering, the later
   response is dropped (the error handler sees `res.locals.responseEnding`), so the client gets
   exactly what was stored. A replay sends the stored JSON text as is.
   A streamed answer (`res.write` before `res.end`; F7) already has its status and headers on the
   wire: the fallback leaves them alone, stores it as not JSON (replay: 409 below), cannot turn it
   into the test-mode 500, and logs instead of leaving a rejected promise or an unended response.
   Bodies over 64 KB of UTF-8, and bodies not sent as JSON (text, CSV, files), are not stored:
   the replay is 409 `IDEMPOTENCY_RESPONSE_UNAVAILABLE` (`details.originalStatus`; the request
   did succeed, read the resource), never the original 2xx with a different body.
   Client gone before any answer (A33): on a required-key route the key is released at once.
   That is safe because those routes write through `respondIdempotent`: if its transaction is
   running, the release waits on the row lock and then finds DONE; if it hasn't started, it
   finds no row and refuses to run. On optional-key routes the key waits for the abandon
   threshold (their writes may not hold the lock). A 499 (the request was refused because its
   client had already left) is released like a 5xx, never stored.
   **Rules this depends on, for every required-key handler:**
   - every database write happens inside `respondIdempotent`'s `fn` (one transaction); a write
     in a transaction of its own before it is not protected by the row lock, and a disconnect
     plus an immediate retry would run it again;
   - work before `respondIdempotent` (validation, an outbound call such as creating a gateway
     order) must be safe to repeat: a disconnect releases the key at once, not only after the
     abandon threshold;
   - optional-key handlers that write in more than one outermost transaction are not
     protected between them: the deadline can refuse the second after the first committed, and
     the retry runs the first again. Keep such writes in one transaction or require the key.
   - **One allowed exception: starting a payment** (payments.md). Its first transaction commits before the gateway is called; it is
     safe to repeat because a hold has at most one live payment (unique index) and is extended only once.
   The scope is `METHOD + mount path + route pattern` (`routerBase`, else `baseUrl`).

**Timeouts must stay well under the abandon threshold.** Work done between the claim and
`respondIdempotent`'s lock (validation, outbound calls such as a payment gateway or SMTP)
is not protected by the row lock. If it outlasted the threshold, a retry could reclaim
the key. The retry would then run the handler, and the first request would be refused at
its lock: no double write, but wasted work. So `HTTP_REQUEST_TIMEOUT_MS`,
`DB_REQUEST_TIMEOUT_MS` and `OUTBOUND_TIMEOUT_MS` are each validated at boot to be at most
⅓ of `IDEMPOTENCY_STALE_SECONDS` (`@cbp/common/env`). A config that breaks this fails the boot.
Keys are scoped per tenant + principal (`staff:<id>`, `customer:<id>`, `partner:<id>`, `guest:<id>`) + route.
`POST /api/booking/sessions` takes no key: nobody is known yet to keep it for, and a second session does no harm (D120).
The header must be a UUID (400 otherwise); the key is compared lower-cased.

## Validation
Joi schemas in `services/<svc>/src/validators/<module>.validators.js`.
`abortEarly: false, stripUnknown: true, convert: true`. Every string has a max
length, every number has bounds, every array has a max size. The OpenAPI
annotation must state the same constraints (reviewed together).

## OpenAPI
- swagger-jsdoc annotations next to routes → `npm run gen:spec` writes
  `openapi/<service>.json` (committed).
- Orval reads them to generate `apps/*/src/api/generated`.
- Never hand-edit generated files. Regenerate once at the end of a change.
- **Published docs (D85):** each service serves `<base>/docs` (a readable page: parameters, body
  fields, curl example, example response per operation) and `<base>/docs/openapi.json`, both from
  the committed spec: `/api/admin/docs`, `/api/booking/docs`, `/api/inventory/docs`,
  `/api/reports/docs`, `/api/partner/docs`. The page is plain HTML without scripts
  (`@cbp/common/http/apiDocs`). `API_DOCS_ENABLED` switches it (off by default in production).
- Examples are generated from the schemas (`http/apiExamples.js`); an `example` in a schema wins.
  `packages/common/tests/apiDocs.test.js` checks every example against its own schema, so a new
  pattern may need a sample there. They don't model rules across fields or database references.
- Backoffice builds most paths from the same Joi schemas the validator uses (route tables and
  master configs; `toOpenApi` carries min/max, length, pattern, positive/greater/less, minItems,
  uniqueItems). A route's `conflict` / `unprocessable` text lists the 409 / 422 codes and
  `details.reason` values it can return.
- A value the server checks against a master table (a tenant's time zone, a state) is a string
  with its shape (length, pattern) in the contract, never an `enum`: the generated client would
  otherwise refuse rows a platform admin adds later.
- `services/backoffice/tests/openapi.test.js` checks the merged `openapi/backoffice.json` (what
  the clients are built from): every protected operation documents 401/403 and is mounted, no
  master-checked value is an enum, and every `reason` a service throws in a 409/422 appears in a
  documented response.

## Versioning
Internal APIs (booking/admin/inventory/reports) are versionless; the client's POS
and partners use `/api/partner/v1`. Breaking partner changes = `/v2`.

## Logging
One JSON line per request: requestId, tenantId, principal, method, route
pattern (not raw URL with ids), status, latencyMs. No bodies on auth/payment routes.
