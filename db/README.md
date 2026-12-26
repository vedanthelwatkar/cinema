# Database: explained

One SQL Server database (2019+) serves every tenant and all five services. This folder is the
**readable picture** of that database. The source of truth is still the migrations in
`packages/db/migrations`. Design rules and the "why" are in [docs/database.md](../docs/database.md)
and [docs/tenancy-and-security.md](../docs/tenancy-and-security.md).

| File | What it is | Edit it? |
| --- | --- | --- |
| `schema.dbml` | Every table, column, index and relationship in [DBML](https://dbml.dbdiagram.io/docs/). Paste it into [dbdiagram.io](https://dbdiagram.io) to see the diagram. DBML has no sort order for index columns, so `DESC` columns appear without it (`backup/schema.sql` keeps them). | No: generated |
| `backup/schema.sql` | Full schema backup as T-SQL: schemas, the RLS function, tables, keys, indexes, CHECKs, foreign keys, the RLS policy and the list of applied migrations. | No: generated |
| `README.md` | This explanation. | Yes |

Both generated files come from a real, migrated database (`npm run db:export`), not from hand-written
notes. CI migrates a fresh SQL Server, regenerates them and fails the pull request if the committed
copies differ. So they always match the migrations on `master`.

## How the data is organised

**86 tables** (plus `SequelizeMeta`, the list of applied migrations) in `dbo` (our data), `Master` and `System` (the client's shared
lists, D100–D103). A fourth schema, `sec`, holds the Row-Level Security function and policy.

| Group | Tables | Notes |
| --- | --- | --- |
| Platform & tenancy | `Tenant`, `TenantDomain`, `TenantSetting` | One row per cinema company. The customer app finds its tenant by host name through `TenantDomain`. |
| Users & access | `User`, `Role`, `RolePermission`, `UserRole`, `UserCinema`, `RefreshToken`, `PasswordResetToken` | Staff logins. `UserCinema` limits a user to some cinemas. Platform admins are the only users with no tenant. |
| Audit & plumbing | `AuditLog`, `IdempotencyKey`, `EmailOutbox` | Every admin write is audited. Idempotency keys make retried requests safe. Emails go out through the outbox. |
| Global masters (shared by all tenants, no RLS) | `Country`, `State`, `City`, `Currency`, `TimeZone`, `Language`, `Genre`, `CensorRating`, `MovieFormat`, `SoundFormat`, `UnitOfMeasure`, `Bank`, `PaymentGateway`, `ProjectionType`, `FilmIndustry` | Seeded and maintained by platform admins only. |
| Tenant masters | `Area`, `Region`, `Territory`, `FilmTerritory`, `FilmTerritoryState`, `CinemaType`, `CinemaTier`, `CinemaRating`, `PaymentMode`, `SeatCategory`, `SalesChannel` | Each company's own lists. Name and Code are unique per tenant. |
| Organisation | `Company`, `CompanyGst`, `CompanyContact`, `CompanyDocument`, `Brand` | The legal entity (PAN, GSTINs per state, documents) and its brands. |
| Cinemas & screens | `Cinema`, `CinemaOperatingHours`, `Screen`, `ScreenFormat` | A cinema belongs to one company (and optionally a brand). Screens list the formats they support. |
| Seat layouts | `ScreenLayout`, `Seat`, `SeatBlock`, `SeatStatusHistory`, `OnlineSeatRule`, `SeatChannelRule`, `HouseSeatReleaseRule` | Layouts are versioned, with start and end dates: one draft and one latest published version per screen. Seats belong to one layout version. Blocks take seats out of sale for a time range, and every block and release is recorded in history. |
| Movies | `Distributor`, `Person`, `Movie`, `MovieGenre`, `MovieLanguage`, `MovieVideoFormat`, `MovieSoundFormat`, `MovieSalesChannel`, `MovieCinemaSetting`, `MovieDistributor`, `MovieShareTerm`, `MovieCredit`, `MovieMedia`, `MovieCertificate`, `MovieRebate` | Distributors and people (cast & crew) are tenant masters. A movie's tabs are child tables saved as whole lists. Share terms are basis points per week. |
| Tax | `TaxPolicy`, `TaxPolicyComponent`, `TaxPolicyGstSlab`, `TaxPolicyLbetRate`, `ShowTaxRule`, `State_Tax_Master` | Tax policies are versioned per state with effective dates; a published version is never edited. Show tax rules are per cinema. `State_Tax_Master` is the client's shared rate table, read by their procedure `Calculate_Movie_Tax`. |

Later weeks add shows and bookings (`ShowSeat` is the only source of seat availability),
vouchers, partners and inventory. Each arrives as a migration, and these files update with it.

## Rules you can see in the schema

- **Tenant isolation, twice.**
  - Every tenant table has `TenantId INT NOT NULL`, and its lookup indexes start with `TenantId`.
    The exceptions are the identity tables that also hold platform rows (User, RefreshToken,
    PasswordResetToken, AuditLog, EmailOutbox): `TenantId` is NULL there for platform admins and
    platform events (D15).
  - On top of that, **every tenant table** (55 tables today) carries SQL Server Row-Level Security (`sec.TenantPolicy`, marked `[RLS]` in
    `schema.dbml`). A filter predicate hides other tenants' rows, and block predicates stop inserting or
    moving a row into another tenant.
  - If the request hasn't set `SESSION_CONTEXT('TenantId')`, RLS returns **nothing** (fail closed).
- **Children can't cross tenants.** Child tables point at their parent with a *composite* foreign key
  `(TenantId, ParentId)` → the parent's unique `(TenantId, Id)`. So a cinema can't reference another
  company's area, even by a bug.
- **Money** is integer paise (`BIGINT`), never decimals. **Times** are `DATETIME2` in UTC (`…Utc` columns).
  Cinema-local opening hours are `TIME(0)`, read in the cinema's own time zone.
- **Optimistic concurrency.** Editable masters have a `RowVersion`. An edit sends back the version it read,
  and a mismatch is a 409 `STALE_WRITE`, never a silent overwrite.
- **Filtered unique indexes** enforce "at most one" rules in the database itself. Examples: one primary
  contact per company, one draft and one current layout per screen. Later: one confirmed booking per seat
  per show.
- **CHECK constraints** guard formats and ranges (codes upper-case, PIN codes, GSTIN/PAN shapes,
  colours, minutes, percentages). They are listed in each table's note in `schema.dbml`.
- **Snapshot isolation** (RCSI) is on for the whole database, and locking reads are explicit where a
  check must see committed data. See docs/database.md, "Querying rules".

## Regenerate

After adding a migration:

```bash
npm run db:migrate
npm run db:export        # rewrites db/schema.dbml and db/backup/schema.sql
```

Commit the regenerated files in the same pull request as the migration. `db:export` uses the same
connection variables as `db:migrate` (the migration login) and only reads the catalog.

## Backups and restore

**What's in the repo is a schema backup, not a data backup.** `backup/schema.sql` rebuilds an empty
database with exactly this structure:

1. Create an empty database and the logins (`packages/db/scripts/create-logins.sql`).
2. With no other connections open, run `backup/schema.sql` as a login with DDL rights. Its first lines switch on snapshot isolation.
3. Run `npm run db:seed` for the platform master data.
4. Future migrations then apply normally (the applied ones are already recorded in `SequelizeMeta`).

**Data backups never go in git.** Real data holds customers' personal details and payments, and it
belongs to the client. On the client's server, take native SQL Server backups on a schedule:

```sql
BACKUP DATABASE [cbp] TO DISK = N'D:\Backups\cbp_full.bak' WITH COMPRESSION, CHECKSUM, INIT;
-- restore: RESTORE DATABASE [cbp] FROM DISK = N'D:\Backups\cbp_full.bak' WITH CHECKSUM, RECOVERY;
```

Keep them on separate storage, and test a restore regularly. The schedule (full nightly, log backups
during business hours) is part of the deployment guide. A `.bak` taken on a newer SQL Server can't be
restored on an older one. That's one more reason the repo keeps the version-independent `schema.sql`.
