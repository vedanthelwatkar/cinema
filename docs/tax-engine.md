# Tax engine

> **Scope v2 (D75):** tax now comes from the client's tax stored procedure through a `TaxProvider`
> seam, in development too (D105). The in-house engine described below is **frozen**: no new work; it answers only the old tax
> policy screens and their simulator, never a ticket, until Q36 decides whether they go. Show-tax charging (ShowTaxCharge, `closeShows`) is parked with the rest of the post-Phase-1 work.

Source spec: `docs/reference/specs/Taxation.txt` (+ the four tax mockups). This
doc turns it into a buildable design. **The pure calculator lives in
`packages/tax` with no DB access**; services load the applicable policy
snapshot and pass it in. The same package has a second entry that does read the database, `@cbp/tax/ticket`:
what the client's procedure needs to know about a show (Provider, below).

## Client procedures (D74, D75, D86, D104)

`TAX_PROCEDURE` and `REBATE_PROCEDURE` name the client's procedures (`dbo.Name`; empty = not
connected). Only the adapter `packages/db/src/clientProcedures.js` calls them, with fixed SQL and
bound values, inside our transaction: they must not commit or roll back, they raise an error to refuse
(everything rolls back), and they finish within `DB_REQUEST_TIMEOUT_MS` (30 s by default). They live in
`dbo`, where the service login may execute.

### Tax: `dbo.Calculate_Movie_Tax`

The client's own procedure and its rate table `dbo.State_Tax_Master`, unchanged, created by migration
`202612291000-client-tax-procedure`. Set `TAX_PROCEDURE=dbo.Calculate_Movie_Tax` once the
rates are loaded: the client's in production, made-up ones in development (below). Rates and procedure are the same for every company (no `TenantId`).

| Parameter | What we send |
| --- | --- |
| `@StateCode` | GST code of the cinema's state (`Master.State.GSTStateCode`); none → 422 `TAX_STATE_CODE_MISSING` |
| `@MovieLanguage` | English `EN`, Tamil `TM`, Marathi `MR` (Maharashtra only, Q53), any other `OT`; by the first part of the language's code (`en`, `en-IN`, `eng`) |
| `@GrossAmount` | the selling price in rupees, as decimal text made from paise |
| `@RebateApplicable` | `Y` when the film has a `MovieRebate` row for that state on the show's business date, of either kind (Q54), else `N` |

It answers with one row in rupees, each amount rounded on its own. We read, in paise: `CGST`, `SGST`,
`SC_Nett` (our `SERVICE_CHARGE`), `TMC`, `CESS`, `LBET` and `NetAmount`, plus `RebateAmount` and
`ReceivableAmount` (price less rebate). The rebate is not a part of the price.

- **Rounding.** The parts can miss the price by a paisa or two. Up to half the number of parts above zero
  (rounded down) goes on the net ticket price, is returned as `roundingPaise` and logged; so the parts always
  add up to the price. A larger difference, a net below zero, a NULL amount, or a receivable that isn't
  price less rebate is 422 `BAD_TAX_RESULT`.
- **Refusals.** Never a ticket without tax: no rate for the state and price (their error 50004) is 422
  `TAX_RATE_NOT_FOUND`; a price that can't carry its taxes (50006, 50008) is 422 `PRICE_BELOW_CHARGES`; a zero
  price (50001) is 422 `PRICE_NOT_TAXABLE`. Any other error of the procedure is a fault: 500, details in the
  log only.
- **Date.** The procedure has no date parameter: it uses the rates of the day it runs, by the server's
  clock, not those of the show date (Q52).

**Loading the rates.** The migration creates the table empty, so every ticket is refused until the DBA runs
`packages/db/scripts/load-client-tax-rates.sql`, which copies the rows from the client's database on the same
server (command at the top of the file). It can be run again: it adds missing rows and never changes one. It
stops without changes when a row here differs from the source, when a source amount has a type other than `P`
or `F` (the procedure would read it as rupees), or when two rates of a state start at the same price and date
(the procedure could take either). It ends by warning about every rate now here: unknown types, overlapping
rates, and states without a rate in force today (Andhra Pradesh and Ladakh with the client's rows: Q50, Q51).
The rows are the client's data and stay out of git.

**Development rates.** `npm run db:test-tax-rates` adds invented rates for every state (`State_Name = 'MADE UP'`), so the procedure
answers without the client's data. It refuses production and any database that isn't on this machine, and
changes nothing when the table has any rate. Never check a real amount with them. To use the client's rates instead, first run
`DELETE dbo.State_Tax_Master WHERE State_Name = 'MADE UP'`, then their script.

**Changing a rate.** The DBA edits the table; there is no screen. Close the old row (`Effective_DateTo` = its last
day) when adding the new one: of two rates that both cover a price, the procedure takes the one with the higher
`Price_From`, even when it is the older. Then run the script again and read its warnings. Once rates here were
changed by hand it reports that they differ from the source and exits with an error, but still makes the
checks. Nothing in the database stops the app logins from writing this table, as with the other shared lists; no
code does.

### Rebate correction (our proposal until Q32 is answered)
The procedure must be created with `SET QUOTED_IDENTIFIER ON` and `SET ANSI_NULLS ON`: `BookingSeat` has a filtered index, and SQL Server refuses to update such a table otherwise.

Parameters `@TenantId, @MovieId, @RequestedBy` (user id); it recomputes every past booking of the movie from
its current `dbo.MovieRebate` rows (none left = no rebate) and returns one row, `CorrectedBookings`: how many
changed. It filters every table by `@TenantId` (Row-Level Security also applies, but only to our tables)
and never calls `sp_set_session_context`. It must be **repeat-safe**: it computes from the current rows, never as
a change on top of the last run, because staff may run it again after a lost response; a second run then
changes nothing.

### Provider

`packages/tax/src/provider.js`: the client's procedure, or 422 `TAX_NOT_CONFIGURED` while it isn't connected, in every
environment (D105): two engines gave different tax for the same ticket.

`@cbp/tax/ticket` (`createTicketTax`) is the one place that knows what the procedure asks beyond the price; the
check below, show pricing and booking all use it. `showFacts` reads those facts once per show (state code, language,
rebate on the business date); `breakup(ctx, facts, price)` is then one procedure call per price. Both run in the
caller's transaction. `POST /api/admin/tax/breakup`
(`Tax:read`) returns the breakup of one ticket, to check a connected procedure; a given
`languageId` must be one of the film's languages (else 400), and without one the film's only language is used
(none or several: 400). `BAD_TAX_RESULT` is also logged as a warning, since it points at a wrong rate row. The in-house
screens stay visible, marked as not used for tickets, until Q36 is answered.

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

## Data model (built: migration `202612091000-tax-policies`, docs/database.md → Tax)

```
TaxPolicy          (TenantId, Scope INDIA|STATE, StateId NULL (STATE only), Name, Version,
                    Status DRAFT|PUBLISHED, EffectiveFromUtc, EffectiveToUtc NULL,
                    DateBasis SHOW|SALE (Q5), RoundingMode (Q4), Description, PublishedBy, PublishedAtUtc,
                    LbetEnabled, LbetRateMode FIXED|BY_FILM_TYPE, LbetFixedRateBp, LbetMethod INCLUSIVE|EXCLUSIVE,
                    LbetDeductCgst, LbetDeductSgst, LbetDeductServiceCharge, LbetDeductTmc, LbetDeductCess)
TaxPolicyGstSlab   (TaxPolicyId, FromPaise, ToPaise NULL, CgstBp, SgstBp)     -- inclusive ranges, bp
TaxPolicyComponent (TaxPolicyId, ComponentType SERVICE_CHARGE|TMC|CESS, AmountPaise,
                    AmountBasis NET|GROSS, LanguageId NULL)                      -- NULL = all languages
TaxPolicyLbetRate  (TaxPolicyId, FilmType, RateBp)
ShowTaxRule        (TenantId, CinemaId, Version, AmountPaise, EffectiveFromUtc, EffectiveToUtc NULL, Remarks)
ShowTaxCharge      (TenantId, ShowId UNIQUE, TicketsSold, AmountPaise, ShowTaxRuleId)   -- Week 4, with Show
```

- Percentages are stored as **basis points** (9% = 900) — integers, no floats.
- Scope CINEMA from the first sketch is not a policy: the only cinema-level item is show tax,
  which is its own append-only table (D46).
- LBET settings are columns on the policy (exactly one per policy), not a 1:1 table. Only
  the settings that take effect are stored: none when LBET is off, film-type rates only in
  `BY_FILM_TYPE` mode, the fixed rate only in `FIXED` mode. The India policy carries no LBET
  setting at all (400 on the field).
- Status shown in the UI (Draft / Scheduled / Active / Expired) is **derived**:
  DRAFT stays DRAFT; a PUBLISHED policy is Scheduled/Active/Expired by comparing
  its dates with now. No job needed to "activate" a policy.
- **One draft per scope** (filtered unique index on (TenantId, Scope, StateId) WHERE DRAFT; a
  second → 409 `DRAFT_EXISTS`; unique refusals are told apart by constraint name, so a version
  number taken by a concurrent create is 409 `STALE_WRITE`). Published policies are **immutable** (409 `PUBLISHED`). A change
  = copy as the next version → edit the draft → publish.
- **Publish** compare-and-sets the draft's RowVersion first (two publishes of one scope can't
  both win), then refuses (409, nothing written):
  - `PUBLISH_BLOCKED` with `problems` while the GST slabs (India) leave a gap or overlap in
    `[0, ∞)` or LBET is incomplete (a fixed rate, or a rate for every film type). The spec's
    known gap (₹105.01–₹117.99, Q3) is reported as `{ type: GAP, fromPaise: 10501, toPaise: 11799 }`
    and stays blocking until the client gives the rate — no default is assumed. `GET` on a draft
    returns the same `problems`, so the UI shows the missing range before anyone presses Publish.
  - `REF_INACTIVE` (`field: components`) if a component names a language retired since the
    draft was saved or copied.
  - `BASIS_CHANGE` if the tax date (`DateBasis`) differs from the previous version's: a
    show-date version followed by a sale-date one leaves advance sales that match neither, so
    the basis stays fixed per scope until Q5 is settled.
  - `OVERLAP` if the new version doesn't start after the latest published one of its scope;
    `BACKDATED` if it starts in the past (5-minute grace) while an earlier version exists.
    The **first** version of a scope may start in the past on purpose: it is the baseline the
    tenant onboards with (the rates already in force), and only later versions are change
    records. A start more than 731 days ahead is refused when the draft is saved (400 on
    `effectiveFromUtc`): published versions are immutable and each next one must start later,
    so a typo like 2099 would block the scope for good (D48).
  - Otherwise the previous version's `EffectiveToUtc` becomes the new one's `EffectiveFromUtc`.
- A draft has **no end date of its own** (it is always open-ended; an `effectiveToUtc` sent
  in the body is ignored): only the next version's publish closes a version, so published
  versions of a scope neither overlap nor leave a gap.
- GST slabs split evenly: `sgstBp` must equal `cgstBp` (intra-state GST), each at most 2000
  (20%, the highest GST rate being 40%). 400 otherwise.
- Two first publishes of a scope have no earlier version to queue on and can deadlock: publish runs in
  `withDeadlockRetry`, so the loser is retried and gets the 409 instead of a 503.
- Approval workflows are out of scope; publish permission = `Tax:edit`. Starting
  or copying a draft, and a cinema's first show tax amount, need `Tax:create`; a later amount ends the one
  in force, so it needs `Tax:edit` as well (D99). A policy applies to every
  cinema of its state (or the country), so changing one also needs tenant-wide access: staff limited
  to some cinemas get 403 (D87).
- The service-charge-by-language variant seen in one Maharashtra mockup is
  supported via `TaxPolicyComponent.LanguageId` (open question — see decisions.md).

## Selecting the policy for a ticket
Input from booking-core: `cinemaId, movieId, showId, sellingPricePaise, atUtc`
(atUtc = show start — confirm with client whether it's show time or sale time;
see decisions.md). Derived: state from cinema, film type + language from movie/show.
- India policy: scope INDIA, published, effective at `atUtc`.
- State policy: scope STATE for the cinema's state, effective at `atUtc` (may be none → no state components).
- Film rebates (`MovieRebate`, D86) are not applied by this frozen engine; with the client's procedure they set `@RebateApplicable`.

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
4. **Net ticket value** = `P − cgst − sgst − Σ component.net − lbet`. Negative → `PRICE_BELOW_CHARGES` (the price
   can't carry its charges; the API answers 422 `UNPROCESSABLE` with that `reason`).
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
**When the tax is worked out (D105):** opening a show or changing its price only *checks* that every price can be taxed
(backoffice.md → Scheduling). The hold *calculates*, before it claims seats, and stores the result; confirm copies it to each
`BookingSeat`. Nothing is calculated again later, and reports read this copy.

What a booking line keeps, all from the provider's answer and none of it from the frozen engine:
- the amounts in paise: price, CGST, SGST, service charge, TMC, CESS, LBET, net, `RoundingPaise`, rebate, receivable;
- `TaxableBasePaise`, the amount GST was charged on (the procedure returns it; our adapter drops it today and has
  to pass it on before the booking tables are built);
- what we asked with: state code, language code, rebate yes or no;
- the provider's name and the date and time it was asked: the procedure uses the rates of that day, so together
  with the inputs they explain the amounts later.

## Show tax
- `ShowTaxRule` per cinema, **append-only** (the spec: "the old record should never be
  overwritten"): a new rule must start after the cinema's latest rule (409 `OVERLAP`) and not in
  the past once a rule exists (409 `BACKDATED`; the first rule is the baseline and may be
  older) and not more than 731 days ahead (400, D48); the latest rule's `EffectiveToUtc` becomes the
  new rule's start. Version = previous + 1. The cinema row is read with an update lock, so two
  adds for one cinema run one after the other (the second then sees the first: `OVERLAP` or
  `BACKDATED`); the unique (cinema, version) is the backstop (409 `STALE_WRITE`). Cinema-restricted staff list and add only their cinemas' rules.
- Week 4 (with Show): `closeShows` job — for each show past start + grace with no ShowTaxCharge,
  count CONFIRMED seats; insert `ShowTaxCharge` with the rule effective at show start
  (`showTaxAmount(rule, ticketsSold)`: the amount if ≥ 1 ticket, else 0). Unique on ShowId → idempotent.
- Show tax is never split across tickets.
- Cancellations after closure don't change it (open question for the client).

## Admin API (`/api/admin/tax`, module `Tax`)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/policies` | `scope`, `stateId`, derived `status` filters; sort effectiveFrom/version/name |
| POST | `/policies` | new draft (`scope`, `stateId` for STATE, content below) |
| GET | `/policies/:id` | with `slabs`, `components`, `lbet`, `lbetRates`, `problems` |
| PUT | `/policies/:id` | replace the draft's content with its `rowVersion` |
| POST | `/policies/:id/copy` | next version of the scope as a draft (optional `name`) |
| POST | `/policies/:id/publish` | `{ rowVersion }`; see Publish above |
| DELETE | `/policies/:id?rowVersion=` | discard a draft |
| GET/POST | `/show-tax-rules` | list (`cinemaId`), append a rule |
| POST | `/simulate` | read-only (`Tax:read`) |
| POST | `/breakup` | read-only (`Tax:read`); the active provider's breakup, see Client procedures |

Content: `name, effectiveFromUtc, dateBasis, roundingMode, description, slabs[]`
(India only), `components[]` (state only), `lbet { enabled, rateMode, fixedRateBp, method,
deduct*, rates[] }` (state only). Instants need `Z` or an offset.

**Simulator** `POST /simulate { cinemaId, movieId | filmType, languageId, sellingPricePaise,
showAtUtc, saleAtUtc?, draftPolicyId? }`: picks the published India policy and the cinema's
state policy with `selectPolicy` (or a draft in place of its scope, to test before publishing),
returns the breakup, the policies used (`{ id, name, version, status }`) and the show tax rule
effective at show start (listed per show, not added to the ticket). `draftPolicyId` must be
one of the tenant's DRAFT policies, and `cinemaId` / `movieId` must be the tenant's (and in the
caller's cinema scope), here and in `POST /breakup`; anything else is 400 `ref.invalid` on that field, so another tenant's
id gets the same answer as an id never used. No slab for the price,
missing policy or a price that can't carry its charges → 422 `UNPROCESSABLE` with `reason`.

## Tests (`packages/tax`)
- Pure unit tests, table-driven: slabs at boundaries (₹105.00, ₹118.00), each
  state config, NET vs GROSS inputs, inclusive vs exclusive LBET, film types,
  rounding always sums to P.
- Golden tests from client-confirmed examples: `test.todo` until Q4 is answered.
- Policy selection: before/at/after effective boundaries, scheduled future policy, gap detection.
