# Tax engine

Source spec: `docs/reference/specs/Taxation.txt` (+ the four tax mockups). This
doc turns it into a buildable design. **The pure calculator lives in
`packages/tax` with no DB access**; services load the applicable policy
snapshot and pass it in.

## Components

| # | Component | Level | Notes |
| --- | --- | --- | --- |
| 1 | CGST + SGST | India policy | slab by ticket selling price |
| 2 | Service charge | State policy | fixed amount, entered as NET or GROSS |
| 3 | TMC (theatre maintenance) | State policy | same as service charge |
| 4 | CESS | State policy | same; may take part in LBET base |
| 5 | LBET | State policy | Kerala fixed %, Tamil Nadu % by film type; base is configurable |
| 6 | Show tax | Cinema | fixed amount per show, only if ≥1 ticket sold; **not** split across tickets |

Ticket prices are **GST-inclusive selling prices** (what the customer pays).
The engine breaks a selling price down into its components.

## Data model

```
TaxPolicy          (TenantId, Scope INDIA|STATE|CINEMA, CountryId, StateId NULL, CinemaId NULL,
                    Name, Version, Status DRAFT|PUBLISHED, EffectiveFromUtc, EffectiveToUtc NULL,
                    Description, PublishedBy, PublishedAtUtc)
TaxPolicyGstSlab   (TaxPolicyId, FromPaise, ToPaise NULL, CgstBp, SgstBp)        -- rates in basis points
TaxPolicyComponent (TaxPolicyId, Type SERVICE_CHARGE|TMC|CESS, AmountPaise, Basis NET|GROSS,
                    LanguageId NULL)                                              -- NULL = all languages
TaxPolicyLbet      (TaxPolicyId, Enabled, RateMode FIXED|BY_FILM_TYPE, FixedRateBp,
                    Method INCLUSIVE|EXCLUSIVE,
                    DeductCgst, DeductSgst, DeductServiceCharge, DeductTmc, DeductCess)  -- BIT flags
TaxPolicyLbetRate  (TaxPolicyId, FilmType, RateBp)
ShowTaxRule        (TenantId, CinemaId, AmountPaise, EffectiveFromUtc, EffectiveToUtc NULL, Remarks)
ShowTaxCharge      (TenantId, ShowId UNIQUE, TicketsSold, AmountPaise, ComputedAtUtc)
```

- Percentages are stored as **basis points** (9% = 900) — integers, no floats.
- Status shown in the UI (Draft / Scheduled / Active / Expired) is **derived**:
  DRAFT stays DRAFT; a PUBLISHED policy is Scheduled/Active/Expired by comparing
  its dates with now. No job needed to "activate" a policy.
- Published policies are **immutable**. A change = new version (copy → edit
  draft → publish). The previous version gets `EffectiveToUtc` set to the new
  one's `EffectiveFromUtc` in the same transaction.
- No two published policies for the same scope/state may overlap in time
  (checked in SQL under an applock).
- **Publishing is blocked** if the GST slabs leave a gap or overlap in
  `[0, ∞)`. The spec's known gap (₹105.01–₹117.99, rate not yet decided by the
  client) must be filled before publish — the UI shows exactly which range is missing.
- Approval workflows are out of scope; publish permission = `Tax.edit`.
- The service-charge-by-language variant seen in one Maharashtra mockup is
  supported via `TaxPolicyComponent.LanguageId` (open question — see decisions.md).

## Selecting the policy for a ticket
Input from booking-core: `cinemaId, movieId, showId, sellingPricePaise, atUtc`
(atUtc = show start — confirm with client whether it's show time or sale time;
see decisions.md). Derived: state from cinema, film type + language from movie/show.
- India policy: scope INDIA, published, effective at `atUtc`.
- State policy: scope STATE for the cinema's state, effective at `atUtc` (may be none → no state components).
- Movie tax exemption (`MovieTaxExemption`) for that state/date applies on top (open question: which components does "tax-free" waive?).

Load both policies with their child rows in **one** query per policy (or one
combined query); never per-component queries.

## Calculation (proposed — confirm with client worked examples)

Let `P` = selling price (paise), GST rate `g` = CGST+SGST for P's slab.

> **Rounding is pending Q4.** `round(...)` below is `@cbp/common/money`
> `mulDiv`/`applyBp` with an explicit mode (`HALF_UP` default; `HALF_EVEN`, `DOWN`,
> `UP` available). Confirm the mode against the client's worked examples before
> golden tests are written.

1. **GST**: `gst = round(P × g / (10000 + g))`; `cgst = round(gst / 2)`, `sgst = gst − cgst`.
2. **Fixed components** (service charge, TMC, CESS): if Basis = GROSS,
   `gross = amount`, `net = round(amount × 10000 / (10000 + g))`; if NET, the
   reverse. The breakup shows both.
3. **LBET** (if enabled): `rate` = fixed or by film type.
   `base = P − (DeductCgst ? cgst) − (DeductSgst ? sgst) − (DeductServiceCharge ? sc.net) − (DeductTmc ? tmc.net) − (DeductCess ? cess.net)`.
   INCLUSIVE: `lbet = round(base × rate / (10000 + rate))`. EXCLUSIVE: `round(base × rate / 10000)`.
   - Kerala per spec: deduct CGST, SGST, SC, TMC, CESS.
   - Tamil Nadu per spec: deduct CGST, SGST, SC, TMC; **CESS not deducted**.
4. **Net ticket value** = `P − cgst − sgst − sc.net − tmc.net − cess.net − lbet`
   (open question: whether the GST inside SC/TMC is shown separately).
5. Return a breakup object `{ sellingPrice, cgst, sgst, components: [...], lbet: { base, rateBp, amount }, netTicketValue, policyRefs: [{id, version}] }`.

Invariant checked in code and tests: all parts add back up to `P` exactly.

> The numbers in the mockups are illustrative and **don't reconcile** with each
> other (e.g. CGST 11.47 on ₹150 at 9%), so they are **not** test oracles. Ask
> the client for 3–4 real worked tickets (Maharashtra, Kerala, Tamil Nadu × film
> types) and turn them into golden tests before building UI on top.

## Snapshot
Every `BookingSeat` stores the full breakup columns (`CgstPaise, SgstPaise,
ServiceChargeNetPaise, ServiceChargeGstPaise, TmcNetPaise, …, LbetPaise,
LbetBasePaise, LbetRateBp, NetTicketPaise`) plus `TaxPolicyIdIndia`,
`TaxPolicyIdState`. Reports read the snapshot — never recompute history.

## Show tax
- `closeShows` job: for each show past start + grace with no ShowTaxCharge,
  count CONFIRMED seats; insert `ShowTaxCharge` with the rule effective at show
  start if count > 0, else amount 0. Unique on ShowId → idempotent.
- Cancellations after closure don't change it (open question for the client).

## Admin features
- Policy list with derived status, filters by scope/state/status.
- Create/edit draft (stepper as in mockups: basic → GST slabs → components →
  LBET → summary), publish, copy as new version.
- **Simulator** endpoint `POST /api/admin/tax/simulate` — same calculator, any
  cinema/movie/price/date, shows which policies were used. Also used by the show
  form's "tax preview".

## Tests (`packages/tax`)
- Pure unit tests, table-driven: slabs at boundaries (₹105.00, ₹118.00), each
  state config, NET vs GROSS inputs, inclusive vs exclusive LBET, film types,
  rounding always sums to P.
- Golden tests from client-confirmed examples (add when received).
- Policy selection: before/at/after effective boundaries, scheduled future policy, gap detection.
