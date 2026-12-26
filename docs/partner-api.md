# Partner / sales channel API (`services/partner`)

For BookMyShow, District, and the client's own POS (and any future channel).
Base path `/api/partner/v1`. Versioned from day one — partners integrate once
and we can't break them.

## Authentication & request signing
Each `PartnerApiKey` has a public **key id** (`pk_live_…`, prefix stored) and a
**signing secret** (shown once at creation, stored encrypted).

Every request carries:
```
X-Api-Key:     <key id>
X-Timestamp:   2026-12-04T10:15:30Z
X-Signature:   hex(HMAC_SHA256(secret, timestamp + "\n" + METHOD + "\n" + path?query + "\n" + sha256hex(body)))
Idempotency-Key: <uuid>          (all POST/DELETE)
```
- Reject if timestamp is outside ±300 s, signature mismatches (constant-time
  compare), key revoked/expired, or source IP not in `AllowedIps` (when set).
- Same 401 body for every auth failure; reason only in our logs.
- Tenant = the key's partner's tenant. Partners can only see shows/cinemas whose
  sales channel is open for them (`ShowSalesChannel` / `MovieSalesChannel` with the
  partner's `SalesChannel`).
- Per-key rate limit (`RateLimitPerMin`), 429 with `Retry-After`; design below.
- Every request logged to `PartnerRequestLog` (no bodies; ids + status + latency).

If BookMyShow/District require their own spec (they usually push their own
contract), we write a thin adapter in `services/partner/adapters/<partner>/`
that maps their calls onto `booking-core`. That work depends on the client
getting us their docs + sandbox; until then we build our generic API below.

## Rate limits (design; built in Week 8 with the partner API, A44/D60)

Two layers, both in memory per process (no Redis):

1. **Per IP, before anything else** (built): the shared global limiter, mounted before body
   parsing, with `RATE_LIMIT_PER_IP_PER_MIN` = 6000 for this service. It only stops floods:
   partners and POS sit behind NAT, so the real limit is per key.
2. **Per API key, right after signature verification** (Week 5):
   - Key: `partner:<PartnerApiKey.Id>`. Counted only once the signature has verified, so an
     unsigned flood can't burn a partner's budget, and a bad signature never reveals whether
     the key exists (it gets the uniform 401 first).
   - Limit: `PartnerApiKey.RateLimitPerMin` (default 600, bounds 10–6000), read with the key in
     the authentication lookup; no extra query.
   - Store: the same bounded fixed-window store (`BoundedMemoryStore`, keys bounded by the number
     of keys); the limit per request comes from the key row (`limit: (req) => req.partnerKey.rateLimitPerMin`).
   - Refusal: 429 `RATE_LIMITED` with `Retry-After` (seconds to the window's end) and the
     `RateLimit` header; logged to `PartnerRequestLog` with status 429.
   - Retried writes: a replay served from the idempotency store still counts (it costs a lookup).
   - Several instances: each enforces the full limit, so the effective limit is N × the setting;
     the admin screen says so, and the client sets it with their instance count in mind.

## Endpoints (generic)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/cinemas` | cinemas available to this partner |
| GET | `/movies?cityId=&date=` | movies with open shows |
| GET | `/shows?cinemaId=&date=` | shows with format, language, prices per category |
| GET | `/shows/:showId/seats` | seat map + live status (AVAILABLE/UNAVAILABLE only; never who holds it) |
| POST | `/holds` | `{ showId, seatIds[] }` → holdId, expiresAt, price + tax breakup |
| POST | `/holds/:holdId/extend` | the same seats 10 minutes longer, up to the partner's `MaxHoldExtensions` (booking-engine.md → Longer holds, D124) |
| DELETE | `/holds/:holdId` | release |
| POST | `/holds/:holdId/confirm` | `{ partnerBookingRef, customer: {name?, email?, mobile?}, amountPaise }` → booking |
| GET | `/bookings/:bookingCode` | status |
| POST | `/bookings/:bookingCode/cancel` | until the show starts; box office: booking-engine.md → Cancel a booking |
| GET | `/changes?since=` | shows created/changed/cancelled since a cursor (for partners who sync) |

Rules:
- `confirm` checks `amountPaise` equals our computed total for the hold; mismatch → 409
  `PRICE_MISMATCH` (prices changed or partner applied its own discount — we
  don't accept silently).
- `partnerBookingRef` is at most 64 characters and case-sensitive.
- Hold TTL per key (`HoldTtlSeconds`), else the company's setting `HOLD_TTL_SECONDS` (10 minutes; D115, D124).
- A partner sees and sells only the cinemas listed for it (`PartnerCinema`), unless it is allowed all; others → 404.
- A partner can only act on its own holds/bookings (`PartnerId` check; others → 404). One exception: cancelling with
  a POS key (below).
- Partner bookings are recorded with `Channel = partner.SalesChannel`,
  `Payment.Provider = 'PARTNER'`, and the partner's reference.
- Webhooks **to** partners (show cancelled, etc.) are out of scope unless the
  partner's spec requires them — note in decisions.md if requested.

## POS usage
Vouchers at the box office come with these endpoints; BookMyShow and District can't use them (D142).
**Cancelling at the box office (D107):** a POS key may cancel a confirmed booking made at the box office or on our own
website and app, for the cinemas the key is allowed to use; any other booking is 404. A BookMyShow or District ticket is
cancelled by them, or their system would still show it as valid. The booking is cancelled and its seats are free at
once. The box office pays the customer; we move no money.

The client's POS uses a key of type POS. Extra endpoints for POS keys only:
- `POST /holds/:holdId/confirm` with `paymentModeCode` from the client's list (`Master.PaymentMode`) + reference where that mode asks for one.
- `GET /bookings/:bookingCode/ticket` — print data.
- `POST /bookings/:bookingCode/checkin` — mark seats as admitted (idempotent).
- Inventory POS endpoints (menu, sales) are served by `services/inventory` with the
  same key + signature middleware from `@cbp/common`.

## Admin
Backoffice screens to create partners, issue/rotate/revoke keys (secret shown
once), set IPs, rate limit, hold TTL, and view request logs.

## OpenAPI and partner guide
`openapi/partner.json` is rendered at `/api/partner/docs` (`API_DOCS_ENABLED`, off by default in
production; D85). The page starts with the partner guide (`services/partner/src/docs/guide.js`):
signing with a tested Node example (`services/partner/examples/signRequest.js`), a shell example
and a known-good test vector, retries, and the planned endpoints. The guide says it is a draft:
the signature check and the endpoints above are not built yet. When they are, verify them against
the same test vector and remove the draft note.
