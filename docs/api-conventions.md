# API conventions

## URLs
- Prefix per service: `/api/booking`, `/api/admin`, `/api/inventory`, `/api/reports`,
  `/api/partner/v1`.
- Plural nouns, kebab-case: `/api/admin/seat-categories/:id`.
- Sub-resources for tabs/children: `/api/admin/movies/:id/credits`.
- Actions that aren't CRUD: `POST /shows/:id/publish`, `POST /holds/:id/confirm`.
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
requestId → helmet → cors → (raw body for webhooks) → express.json(limit) → hpp
→ rateLimit → authenticate → tenantContext → authorize(module, action)
→ validate({ params, query, body }) → idempotency (where required)
→ controller → service (inside withTransaction for tenant data)
→ errorHandler
```

## Errors
```json
{ "error": { "code": "SEATS_UNAVAILABLE", "message": "One or more seats are no longer available.",
             "details": { "seatIds": [1203, 1204] }, "requestId": "req_7f3c…" } }
```

| HTTP | When | Example codes |
| --- | --- | --- |
| 400 | validation | `VALIDATION_ERROR` (details = field errors) |
| 401 | no/invalid credentials | `UNAUTHENTICATED` |
| 403 | authenticated but not permitted (same tenant) | `FORBIDDEN`, `ACCOUNT_INACTIVE` |
| 404 | missing **or other tenant's** | `NOT_FOUND` |
| 409 | state conflict | `SEATS_UNAVAILABLE`, `STALE_WRITE`, `IDEMPOTENCY_KEY_REUSED`, `IDEMPOTENCY_IN_PROGRESS`, `PRICE_MISMATCH`, `SHOW_OVERLAP`, `INSUFFICIENT_STOCK` |
| 422 | valid shape, broken business rule | `HOLD_EXPIRED`, `SHOW_NOT_OPEN`, `CANCELLATION_WINDOW_CLOSED`, `VOUCHER_INVALID` |
| 429 | rate limited | `RATE_LIMITED` |
| 500 | bug | `INTERNAL` (message generic; details only in logs) |

Error codes are constants in `@cbp/common/errors/codes.js`; the frontends switch
on `code`, never on `message`.

## Pagination
`?page=1&pageSize=25` (max 100) → `{ items, page, pageSize, total }`.
For very large tables (ledger, logs) use keyset: `?after=<cursor>&limit=50` →
`{ items, nextCursor }`.

Sorting: `?sort=name` or `?sort=-createdAt`, mapped through an allow-list per endpoint.

## Idempotency
Required (`Idempotency-Key` header, UUID) on: holds, release, payment create,
confirm, cancel, refunds, partner POSTs, POS sales, GRN/transfer/adjustment
approve. Optional but honoured elsewhere.

Implementation (`@cbp/common/idempotency`), modelled on a proven pattern:
1. `requestHash = sha256(method + path + canonicalJson(body))` (key order ignored).
2. Insert `IdempotencyKey (TenantId, PrincipalKey, Scope=route, Key, RequestHash,
   Status='IN_PROGRESS', ExpiresAtUtc=+24h)` in its own short transaction.
   - UQ violation → read the existing row:
     - expired, or IN_PROGRESS for more than 300 s (abandoned) → delete and claim again.
     - different hash → 409 `IDEMPOTENCY_KEY_REUSED`.
     - same hash + DONE → replay stored status + body, header `Idempotent-Replayed: true`.
     - same hash + IN_PROGRESS → 409 `IDEMPOTENCY_IN_PROGRESS` (client retries later).
   Two concurrent requests with one key: the second INSERT waits on the first's key
   lock and then hits the constraint, so exactly one handler runs.
3. Run the handler. Write handlers call `respondIdempotent(req, res, status, fn)`,
   which stores response + DONE in the **same transaction** as the business write.
   Otherwise the response is finalised when it finishes: a 2xx/4xx is stored as DONE,
   a 5xx deletes the row so the client can retry. Bodies over 64 KB are not replayed
   (a fixed error body is stored instead).
Keys are scoped per tenant + principal (`staff:<id>`, `customer:<id>`, `partner:<id>`) + route.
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

## Versioning
Internal APIs (booking/admin/inventory/reports) are versionless; the client's POS
and partners use `/api/partner/v1`. Breaking partner changes = `/v2`.

## Logging
One JSON line per request: requestId, tenantId, principal, method, route
pattern (not raw URL with ids), status, latencyMs. No bodies on auth/payment routes.
