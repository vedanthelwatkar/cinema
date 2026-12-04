# Reporting API (`services/reporting`)

The client builds the reporting UI. We provide read-only, tenant-scoped,
paginated, exportable APIs. Base path `/api/reports`.

## Safety & speed
- Connects with the **`cbp_reporting`** DB login: SELECT only on views in the
  `rpt` schema. It can't write anything even if the code tried.
- RLS still applies (session context set per request), plus `TenantId` in every query.
- Staff JWT with `Reports.read`; cinema-restricted users only get their cinemas.
- Every report requires `from`/`to` (business dates); max range 92 days (configurable).
  Longer ranges → split by the client UI.
- Hand-written parameterised SQL over views — aggregation happens in SQL
  (`GROUP BY`), never by loading rows into Node.
- Read from snapshots (`BookingSeat` tax/price columns), never recompute history.
- Each report has a supporting index; check the plan for a 1-year, 50-cinema dataset
  during the load test.
- Response shape: `{ columns: [...], rows: [...], totals: {...}, page, pageSize, total }`.
  `?format=csv` streams CSV for export (no row limit, still range-limited).

## Endpoints (to finalise with the client in week 1)

| Report | Endpoint | Group by / filters |
| --- | --- | --- |
| Booking list | `/bookings` | date, cinema, movie, show, channel, status |
| Sales summary | `/sales` | by day / cinema / screen / movie / show / channel / seat category |
| Occupancy | `/occupancy` | by show / screen / cinema / movie: capacity, sold, % |
| Tax summary | `/tax` | by cinema / state / day: CGST, SGST, SC, TMC, CESS, LBET; show tax separately |
| Show tax | `/show-tax` | by cinema / date |
| Distributor share | `/distributor-share` | by movie / week / distributor (net collections × share %) |
| Voucher usage | `/vouchers` | by voucher / date |
| Refunds & cancellations | `/refunds` | by date / reason / channel |
| Payments | `/payments` | by mode / provider / status |
| Partner sales | `/partners` | by partner / date |
| F&B sales | `/fnb-sales` | by cinema / product / day |
| Stock on hand | `/stock` | by store / product / batch, as of now |
| Stock movement | `/stock-movement` | by store / product / movement type |
| Expiry | `/stock-expiry` | batches expiring within N days |
| Period comparison | `/compare` | any of sales/occupancy for period A vs B (e.g. YoY) |

Distributor share: confirm the formula with the client (net of which taxes) before building.

## Views (`rpt` schema)
One view per subject, already joined and flattened, with `TenantId` and
`BusinessDate` as leading columns. Created and changed only through migrations.
