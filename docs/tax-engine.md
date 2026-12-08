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

## Calculation (`packages/tax`, built)

`calculate({ sellingPricePaise, filmType, languageId, india, state })` → breakup. Pure: the
service loads the policies; the calculator never reads a clock or the database.

**Rounding rule (provisional, Q4).** Every derived amount is rounded **once** to whole paise
with the India policy's `rounding` (`HALF_UP` default; `HALF_EVEN`, `DOWN`, `UP` available),
via `@cbp/common/money` `mulDiv` (BigInt, exact). CGST takes the rounded half of the GST, SGST
the rest (they differ by at most one paisa). The net ticket value is the remainder, so the parts
add back up to the selling price **exactly** — asserted for every price from ₹0 to ₹500 in
37-paise steps × every state set-up × film type.

Let `P` = selling price (paise), GST rate `g` = CGST + SGST bp of the slab containing `P`.

1. **GST**: `gst = round(P × g / (10000 + g))`; `cgst = round(gst × cgstBp / g)`, `sgst = gst − cgst`.
   No slab for `P` → `NO_GST_SLAB` (never a guessed rate).
2. **Fixed components** (service charge, TMC, CESS): GROSS → `net = round(amount × 10000 / (10000 + g))`;
   NET → `gross = round(amount × (10000 + g) / 10000)`. A row for the show's language wins over
   the all-languages row; no row → 0.
3. **LBET** (if enabled): `rate` = fixed, or by the movie's film type (REGIONAL / HOLLYWOOD /
   OTHERS; the spec's Tamil / Hollywood / Bollywood & Others for Tamil Nadu).
   `base = P − (DeductCgst ? cgst) − (DeductSgst ? sgst) − (DeductServiceCharge ? sc.net) − (DeductTmc ? tmc.net) − (DeductCess ? cess.net)`.
   INCLUSIVE: `round(base × rate / (10000 + rate))`. EXCLUSIVE: `round(base × rate / 10000)`.
   Kerala = deduct all five; Tamil Nadu = all but CESS — configuration, not code.
4. **Net ticket value** = `P − cgst − sgst − Σ component.net − lbet`. Negative → `PRICE_BELOW_CHARGES`
   (the price can't carry its charges; the simulator and price cards show it as a 400).
5. Breakup: `{ sellingPricePaise, rounding, gst: { cgstBp, sgstBp, cgstPaise, sgstPaise },
   components: [{ type, basis, netPaise, grossPaise, gstPaise }], lbet: { applied, basePaise,
   rateBp, amountPaise, method }, netTicketPaise, policies: { india: {id, version}, state } }`.

Also exported: `slabProblems(slabs)` (GAP / OVERLAP / NO_OPEN_END / BAD_RANGE / EMPTY, slabs
inclusive at both ends, last one open), `lbetProblems(lbet)` (every film type needs a rate),
`selectPolicy(policies, { showAtUtc, saleAtUtc })`, `showTaxAmount(rule, ticketsSold)`.

**Date basis (Q5, provisional).** Each policy has `DateBasis` SHOW (default) or SALE: it is
tested at the show start or at the sale time accordingly; if two match across a basis change,
the latest `EffectiveFrom` wins.

> The numbers in the mockups are illustrative and **don't reconcile** with each
> other (e.g. CGST 11.47 on ₹150 at 9%), so they are **not** test oracles. Tests use
> hand-computed values from the formulas above; the client's 3–4 worked tickets (Q4) become
> golden tests (`test.todo` today).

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
