# Database

Microsoft SQL Server 2019+. One database, shared by every service. Schema lives
only in `packages/db/migrations`.

The client's draft design (`docs/reference/db-draft/v7_1_*.txt`) is a useful
field checklist, but **not** the schema. This doc wins where they differ.

## Database-level settings (run once, in the first migration or deploy doc)

```sql
ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON;  -- readers don't block writers
ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;
```

The first migration (`202612040900-db-settings`) applies these. Switching RCSI needs every
other session to leave the database, and SQL Server does not bound that wait: measured on
SQL Server 2022, `WITH NO_WAIT` and `SET LOCK_TIMEOUT` both still block until the client gives
up, whether the other session is idle or mid-transaction. `ROLLBACK IMMEDIATE` would kill other
people's sessions on the client's server, so we don't use it. Instead the migration runs the
ALTER on a pooled connection it holds exclusively, with a 5 s client-side timeout. If RCSI is still off after that, it
stops with "close every other connection … then run db:migrate again" and changes nothing.
**Operator step:** run the first `db:migrate` with the services stopped and no other
connections to the database (SSMS query windows, sqlcmd, report tools). Later migrations don't
need this, because the guard skips the ALTER once RCSI is on. `ALLOW_SNAPSHOT_ISOLATION ON` waits only for open
transactions (idle sessions don't block it) and is bounded the same way. Covered by
`packages/db/tests/migrations.int.test.js`.

**Trace flag 11042 (server setting, D87).** Row-Level Security reads `SESSION_CONTEXT`, which Microsoft
documents as able to return wrong results, or fail the query, inside a parallel plan on several SQL
Server versions. Set `-T11042` as a startup parameter of the instance: it keeps such queries serial.
Every service logs a warning at boot while the flag is off. Queries also filter by `TenantId`
themselves (`withTenant`), so isolation doesn't rest on this alone. Check the client's exact build
against Microsoft's list at deploy (Q18).

Service logins (`packages/db/scripts/create-logins.sql`; the user names are fixed, the RLS
predicate checks them):
- `cbp_app` — used by booking, backoffice, inventory, partner. `db_datareader` +
  `db_datawriter` + EXECUTE on `dbo`. **Not** `db_owner`. Subject to RLS; the Bypass key
  does nothing for it (D51).
- `cbp_system` — the same services' system pool (`withSystemContext`: pre-tenant lookups,
  platform routes, jobs). Same rights as `cbp_app`; RLS honours Bypass for it (D51).
- `cbp_reporting` — used by reporting. SELECT on the `rpt` schema views only.

**After every `db:migrate`, run `packages/db/scripts/limit-logins.sql`** (sysadmin or `db_owner`; no passwords in it, safe to repeat; D128):
`sqlcmd -S <server> -E -C -b -d <database> -i packages/db/scripts/limit-logins.sql`. It gives the schemas `sec`, `Master` and `System` to `dbo` (else Row-Level Security refuses every read there), takes from
`cbp_app` the right to write any table without a `TenantId` (tax rates, shared lists, `SequelizeMeta`), and from `cbp_system` the tax rates, the address lists and `SequelizeMeta`. A service in
production doesn't start until it has run; in development it is a warning in the log.

After restoring a backup from another server, run `create-logins.sql` again with that
database's name in its `:setvar DbName` line: the restored users still point at
the old server's logins, and the script links them to this one's.

Migrations run with a separate DDL-capable login (`cbp_migrator`), never at app boot. Its data
pre-checks run under Bypass through `runBypassed` / `replaceCheck` (migrationHelpers).

## SQL Server on Windows (development and production, D98)

One-time setup per machine, as a Windows administrator. Any edition works from 2019 on; development uses
the free Developer edition. **Production needs Standard edition or higher, not Express** (D105): Express stops at 10 GB per
database (seats of shows alone can pass that in weeks) and uses about 1.4 GB of memory.

1. **Port:** SQL Server Configuration Manager → Protocols → TCP/IP: enabled, and under IP Addresses → IPAll
   a fixed TCP port (1433). A named instance (`SQLEXPRESS`) gets a random port until you set one; the
   services connect by host and port, not by instance name.
2. **Logins:** server properties → Security → "SQL Server and Windows Authentication mode". The platform's
   logins are SQL logins.
3. **Startup parameter** `-T11042` (above). Restart the SQL Server service after steps 1–3.
4. **Database**, in SSMS: `CREATE DATABASE [cbp] COLLATE Latin1_General_100_CI_AS;` It is the only
   database development needs (D106).
5. **Logins script:** open `packages/db/scripts/create-logins.sql`, turn on Query → SQLCMD Mode, fill in the
   passwords (don't save them in the file), run it. It stops before
   changing anything while a login it must create still has the sample password.
6. `npm run dev:setup` writes the `.env` files ([local-setup.md](local-setup.md)). Close the SSMS query windows,
   then `npm run db:migrate`, `limit-logins.sql` (below the logins above), `npm run db:seed` and `npm run db:test-tax-rates` (made-up tax rates, development only).

**Integration tests** erase and rewrite the database they run on, so they never use `cbp`: they run on GitHub for
every pull request, or locally on a throwaway database that is dropped afterwards (`.env.integration`).

A development instance has a self-signed certificate: set `DB_TRUST_SERVER_CERTIFICATE=true` there, never in
production.

## Naming

| Thing | Convention | Example |
| --- | --- | --- |
| Table | PascalCase, singular | `Cinema`, `ShowSeat`, `BookingSeat` |
| Column | PascalCase | `TenantId`, `StartsAtUtc`, `AmountPaise` |
| PK | `Id` | `INT IDENTITY` (or `BIGINT` for high-volume tables) |
| FK | `<Entity>Id` | `CinemaId` |
| Index | `IX_<Table>_<Cols>` | `IX_Show_TenantId_CinemaId_BusinessDate` |
| Unique | `UQ_<Table>_<Cols>` | `UQ_Cinema_TenantId_Code` |
| Check | `CK_<Table>_<Col>` | `CK_Booking_Status` |
| Trigger | `TR_<Table>_<Purpose>` | `TR_AuditLog_AppendOnly` |
| Filtered index | `IX_`/`UQ_` name + a suffix naming the filter: `_Open`, `_Live`, `_Active`, `_Primary` | `UQ_TaxPolicy_TenantId_Scope_StateId_Open` |
| Money | `<Name>Paise BIGINT` | `TotalPaise` |
| UTC time | `<Name>AtUtc DATETIME2(3)` | `CreatedAtUtc` |
| Local date | `DATE` | `BusinessDate` |
| Status/enum | `VARCHAR(n)`, n sized to the values (4–20 today; new columns use 20) + CHECK constraint, mirrored in `@cbp/common/constants` | `Status` |

Raw SQL: a `Date` passed in `replacements` or `bind` is written as UTC text
(`2026-12-25T10:00:00.000`) by the query wrapper every `createSequelize` instance carries
(`packages/db/src/utcText.js`, D88). Sequelize on its own writes it in the process's time zone with
an offset, which `DATETIME2` drops. `npm run test:integration:tz` runs the time-sensitive
integration tests again under Asia/Kolkata to keep it that way.
What keeps dates in UTC is the Sequelize `timezone: '+00:00'` setting plus the `utcText` wrapper for raw SQL;
`DATETIME2()` in the models is only a short name for `DATE(3)` (`packages/db/tests/dates.test.js`).
**Seat blocks saved before D88 from a machine on Indian time are 5 h 30 min late.** Only development databases
can hold them (nothing is live): re-create the database, or release those blocks and block again.

Sequelize models: `freezeTableName: true`, `timestamps: true` with
`createdAt: 'CreatedAtUtc'`, `updatedAt: 'UpdatedAtUtc'`, dates typed with
`@cbp/db/types` `DATETIME2()` (D24), attribute names = PascalCase column names, and a
`defaultScope` excluding `PasswordHash`, `TokenHash` and `*Encrypted`.
Tenant-owned child tables reference their parent with a composite
`(TenantId, ParentId)` FK to `UQ_<Parent>_TenantId_Id` (D20). Pre-tenant identity tables with a
nullable `TenantId` (User, RefreshToken, PasswordResetToken) also carry a persisted
`TenantKey = ISNULL(TenantId, 0)`; token FKs use `(TenantKey, UserId)`, so a NULL tenant is
checked too (R16).

Known exceptions to the conventions, kept on purpose (renaming would rebuild keys for no gain):
- Time columns not named `*AtUtc`: `SeatBlock.FromUtc/ToUtc`, `User.FailedWindowStartUtc`,
  `User.LockedUntilUtc`, `EmailOutbox.NotAfterUtc`, `Voucher.ValidFromUtc/ValidToUtc` (all UTC, DATETIME2(3)).
- `UQ_TaxPolicyComponent_TenantId_TaxPolicyId_Type_LanguageId` abbreviates `ComponentType`.
- Indexes that don't start with `TenantId`, because the lookup happens before the tenant is
  known (D13): `UQ_User_Email`, `UQ_TenantDomain_Host`, the token-hash keys and token
  `UserId`/`FamilyId`/`ExpiresAtUtc` indexes, and the client's API credentials on `Master.SalesChannel`
  (`UQ_SalesChannel_Username_Set`, `UQ_SalesChannel_LicenseKeyHash_Set`, D102).
- Server-generated file paths are `VARCHAR` (ASCII by construction), except
  `MovieMedia.FilePath`, which is `NVARCHAR` (it is in a unique key; values are ASCII).
- CHECKs with no list in `constants.js`: the source and status columns of the client's address tables
  (`CityDistrictMapping`, `PostalCode`, `PostalArea`, `PostalAreaMapping`, `Village`,
  `VillagePostalCodeMapping`, D103). Only the load script writes them, with the client's values.
- Open sets with no CHECK, validated in code: `EmailOutbox.TemplateKey` (templates are code)
  and `TenantSetting.[Key]` (settings arrive feature by feature). Soft delete only where
listed (`IsActive BIT`); otherwise rows are never deleted when referenced.

**Constants mirror CHECK constraints.** Changing an enum = migration +
`constants.js` in the same commit.

## Standard columns

Every tenant-owned table:
```
Id            INT IDENTITY PRIMARY KEY
TenantId      INT NOT NULL REFERENCES Tenant(Id)   (child tables: via the composite (TenantId, ParentId) FK to their parent instead)
...
IsActive      BIT NOT NULL DEFAULT 1          (masters only)
CreatedAtUtc  DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()
CreatedBy     INT NULL                         (UserId)
UpdatedAtUtc  DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()
UpdatedBy     INT NULL
RowVersion    ROWVERSION                       (editable masters: optimistic concurrency)
```

Edits to masters send the `RowVersion` they read; mismatch → 409 `STALE_WRITE`.
Prevents two admins silently overwriting each other.

## Global vs tenant tables

**Client-named tables (D100–D103).** `Currency`, `TimeZone`, `Country`, `State`, `City`, `CinemaTier`,
`CinemaGrade`, `CinemaTerritory`, `FilmTerritory`, `PaymentMode`, `CinemaBusinessHours`, `SalesChannelCategory`, the
address tables (below), and per company `CinemaType` and `SalesChannel`, live in the client's `Master` schema, and `Module` in `System`, with the client's
column names (`Master.City.CityName`). Models map them to
our attribute names, so services read `Code` and `Name` as everywhere; raw SQL uses the real columns.
On a database first created with D100, client rows have the client's ids; ours start at 1,000,000. A
database seeded earlier keeps the ids it had, so never join it to the client's by id: rebuild it.
`Master` and `System` are created by `create-logins.sql`, owned by `dbo` (a migration run without that script
creates them owned by the migration login, which works but gives that login more rights than it needs).

**Global (no TenantId, platform-admin managed, seeded):** `Country`, `State`,
`City`, `Currency`, `TimeZone`, `Language`, `Genre`, `CensorRating`,
`MovieFormat` (2D/3D/IMAX/4DX…), `SoundFormat`, `UnitOfMeasure` (base set),
`ProjectionType` (DCI / non-DCI), `FilmIndustry`, `Bank` (+ `IfscPrefix`), `PaymentGateway`
(scope v2, migration `202612220900`; Code + Name unique, SortOrder),
`Permission` modules/actions, status lookup tables.

**Everything else is tenant-owned.** If unsure, make it tenant-owned.

## Entity list by domain

Columns listed are the important ones, not exhaustive. Use the mockups in
`docs/reference/mockups/` for the full field lists of masters.

### Platform & tenancy
- `Tenant` (Code, Name, Status, LogoPath, PrimaryColor, SecondaryColor (`#RRGGBB`, rule under a binary collation since `202612091100-review-cleanup`), DefaultTimeZone, SupportEmail)
- `TenantDomain` (TenantId, Host UNIQUE) — customer app resolves tenant by host
- `TenantSetting` (TenantId, Key, Value) — hold time, seats per booking, held seats per address, start of the business day; edited as one record (backoffice.md → Settings, D140)
- `PaymentGatewayConfig` (PublicId (in the webhook address, unique everywhere), CompanyId NULL = every company (Q61), Provider, Environment SANDBOX/PRODUCTION, MerchantId, SecretEncrypted, SecretOldEncrypted (while it is being changed; Cashfree signs its webhooks with the same secret), IsActive; `202612301100-payments`); unique `(TenantId, CompanyId, Environment) WHERE IsActive = 1`; one with payments is deactivated, never changed to another merchant (payments.md → Credentials)

### Users & access
- `User` (TenantId NULL only for platform admins, IsPlatformAdmin (D20), Email UNIQUE platform-wide (D13), PasswordHash, Name, Mobile, Status, FailedLoginCount, FailedWindowStartUtc, LockedUntilUtc, LastLoginAtUtc, PasswordChangedAtUtc, TokenVersion (D52), EditVersion (D87) — admin edits are compare-and-set on EditVersion, which every admin edit bumps; ROWVERSION also moves on each login)
- `Role` (TenantId, Name, IsSystem), `RolePermission` (RoleId, Module, CanRead, CanCreate, CanEdit, CanDelete)
- `UserRole` (TenantId, UserId, RoleId); `RolePermission` also carries TenantId (child tables carry TenantId)
- `UserCinema` (TenantId, UserId, CinemaId) — restrict staff to cinemas; created with the Cinema migration in Week 2 (D17); composite FKs to `User` and `Cinema`, RLS; see D38
- `RefreshToken` (TenantId NULL for platform admins (D15), UserId/CustomerId, TokenHash, FamilyId, ExpiresAtUtc, RevokedAtUtc, ReplacedById)
- `PasswordResetToken` (TenantId NULL for platform admins, UserId, TokenHash, ExpiresAtUtc, UsedAtUtc) — not written since staff links stopped (D95); kept for customer password resets
- `AuditLog` BIGINT (TenantId, UserId, Action, Entity, EntityId, BeforeJson, AfterJson, Ip, RequestId, AtUtc)

### Location & organisation masters (tenant)
Simple masters (generic pattern) share: `Name` (UQ per tenant), `Code` (UQ per tenant,
upper-case), `Description`, the standard master columns, and `UQ_<T>_TenantId_Id` for composite FKs (D34):
- `Area` (+ `CityId` → City, `Pincode`; name unique per city, `UQ_Area_TenantId_CityId_Name`, D96), `Territory` (+ `StateId` → State)
- `Master.CinemaType` (per company, RLS; the client's columns, D102)
- `FilmTerritoryState` (TenantId, FilmTerritoryId → `Master.FilmTerritory`, StateId) — the states a company maps to a
  shared territory, edited as one sub-resource
- Shared since D101, in schema `Master`: `CinemaTier`, `CinemaGrade` (+ `DisplayOrder`, unique; was `CinemaRating`),
  `CinemaTerritory` (was `Region`), `FilmTerritory` (+ `FilmTerritoryType` CIRCUIT/NATIONAL), `PaymentMode`
  (+ `AllowOnline`, `AllowOffline`, `RequiresReferenceNumber`, `RequiresGateway`). `Cinema.CinemaRatingId` and
  `Cinema.RegionId` keep their names (earlier migrations look for them) and point at the grade and the territory.
- `SeatCategory` (+ `SortOrder`, `ColorHex` `#RRGGBB`, `ShowOnline` (default 1), `IconImage` VARBINARY ≤ 64 KB +
  `IconSha256` (both or neither; the seat icon in the database, D80; never in list/detail attributes))
- Addresses (D103), shared, in schema `Master`, empty until the client's data is loaded (next section): `District` (StateId),
  `CityDistrictMapping`, `PostalCode` (`PINCode`, unique per country), `PostalArea` (a named area of a PIN), `Village`
  (DistrictId), `PostalAreaMapping` (area → district and a city and/or village; one active row per area),
  `VillagePostalCodeMapping`. A row the client has not reviewed is inactive, and CHECKs keep it so. Our per-company `Area`
  (cinema areas) is separate and has no link to `PostalArea`.
- Shared since D102: `Master.CinemaBusinessHours` (+ `BusinessDayStartTime`, whole hours by CHECK, `DefaultIntervalMinutes`),
  `System.Module` (+ `DisplayOrder` unique, `IsSalesModule`), `Master.SalesChannelCategory` (two fixed rows, no model)
- `Master.SalesChannel` (per company, RLS; + `ChannelType` ONLINE/OFFLINE, `SalesChannelCategoryId` (one FK over both keeps
  them in step), `AllowedModules` JSON array of module codes, `IsSystem`): WEB, APP, BOXOFFICEPOS, BMS, DISTRICT seeded per
  tenant at creation (D35, D102). The client's credential columns (`Username`, `PasswordHash`, `LicenseKeyHash`, …) are in the
  table but not in the model until the partner API uses them
- `Company` (legal entity: Name, PAN, CIN, address), `CompanyGst` (CompanyId, StateId, Gstin, IsMain; several per state,
  one active main one: filtered unique index `UQ_CompanyGst_TenantId_CompanyId_StateId_Main`, `202612301400-two-gstins`, D144)
- `CompanyContact` (one primary per company, filtered unique index), `CompanyDocument` (DocumentType, FilePath, FileName, ExpiresOn)
- `Brand` (CompanyId, Name, LogoPath, colours); `UQ_Brand_TenantId_CompanyId_Id` also serves lookups by (TenantId, CompanyId) (the separate index was dropped in `202612091100-review-cleanup`)

### Cinema & screens
- `CinemaComplex` (optional grouping; not built yet), `Cinema` (CompanyId, BrandId, Code, ErpCode, Name, DisplayName, CinemaTypeId, CinemaTierId, CinemaRatingId, AreaId, RegionId, TerritoryId, StateId, CityId, address, Pincode, Latitude/Longitude `DECIMAL(10,7)`, TimeZoneId → TimeZone master, CurrencyId, CinemaBusinessHoursId → `Master.CinemaBusinessHours`, BusinessDayStartHour `TINYINT` 0–23 = that row's hour (D102), ShowBrokenSeatsOnline `BIT` default 0 (D83), DefaultTrailerMinutes `SMALLINT` 0–60 default 0 (what a new show starts with; D124, migration `202612301060-client-answers`), DefaultBookingClosesMinutes `SMALLINT` -1440–1440 default -10 (the same for online booking; D126, `202612301070-booking-close`), GstinOverride, FSSAI number/expiry, contacts, IsActive, RowVersion). Every tenant ref is a composite `(TenantId, XId)` FK; `Code` and `Name` unique per tenant, `ErpCode` unique when set (migration `202612041020-cinema`)
- `CinemaOperatingHours` (CinemaId, DayOfWeek 1 = Monday … 7, IsClosed, OpensAt/ClosesAt `TIME(0)` cinema-local; ClosesAt ≤ OpensAt = closes after midnight; one row per day)
- `Screen` (CinemaId, Code + Name unique per cinema, ScreenType, ProjectionTypeId (global, scope v2), Description, Width/HeightMeters, Capacity (= current layout's seat count, read-only), CleaningMinutes 0–120 default 15, IsActive, RowVersion); `ScreenFormat` (ScreenId, MovieFormatId) = supported formats (migration `202612071000-screens-layouts`)
- `SeatCategory` — see Location & organisation masters (Name e.g. Recliner/Gold/Silver)
- `ScreenLayout` (ScreenId, Version, Status DRAFT/PUBLISHED, IsCurrent (= the latest published version), GridRows/GridCols 1–100, SeatCount 1–1000, PublishedAtUtc, EffectiveFromDate/EffectiveToDate (cinema business dates; published only, To NULL = open-ended; where ranges overlap the higher version wins; migration `202612221000`), RowVersion) — layouts are versioned; filtered unique indexes allow one DRAFT and one IsCurrent per screen
- `Seat` BIGINT (ScreenId, ScreenLayoutId, RowLabel, SeatNumber, Label e.g. "E7", GridX, GridY, SeatCategoryId, SeatType NORMAL/WHEELCHAIR/COMPANION/COUPLE, CoupleGroup (COUPLE only), IsActive); unique per layout: Label, (GridY, GridX), (RowLabel, SeatNumber); FK (TenantId, ScreenId, ScreenLayoutId) → ScreenLayout so a seat's screen is DB-checked. Not a full master on purpose: only CreatedAtUtc (draft seats are deleted and re-inserted on each save, published seats never change; who did it is in AuditLog)
- `SeatBlock` BIGINT (ScreenId, SeatId, Reason BROKEN/HOUSE/VIP, FromUtc, ToUtc NULL = open, Note, ReleasedAtUtc/By) — broken-seat blocking; FK (TenantId, ScreenId, SeatId) → Seat. The only change after insert is the release (no UpdatedAtUtc/By)
- `OnlineSeatRule` (ScreenId, SeatCategoryId, SalesChannelId, ReleaseMinutesBeforeShow 1–1440 / MaxOnlinePercent 0–100, exactly one by CHECK; unique per screen + category + channel)
- `SeatChannelRule` (CinemaId, ScreenId NULL, SeatCategoryId NULL, SeatLabel NULL, BlockFor ONLINE/POS, Note; D83): scope = cinema narrowed by screen, category or one seat; a seat label needs a screen and no category (CHECK); unique per (TenantId, CinemaId, ScreenId, SeatCategoryId, SeatLabel, BlockFor) with NULL as a value; composite FKs to Cinema, SeatCategory and Screen on (TenantId, CinemaId, ScreenId) → `UQ_Screen_TenantId_CinemaId_Id`, so the screen is DB-checked to be the cinema's; filtered indexes on (TenantId, ScreenId) and (TenantId, SeatCategoryId) (migration `202612221100-seat-channel-house-rules`)
- `HouseSeatReleaseRule` (CinemaId, ScreenId NULL, ReleaseMinutesBeforeShow 1–1440, DaysOfWeek `TINYINT` mask 1–127 (bit 0 = Monday … bit 6 = Sunday), FromDate/ToDate `DATE` cinema-local, inclusive, ToDate ≥ FromDate, Note); FKs (TenantId, CinemaId) → Cinema and (TenantId, CinemaId, ScreenId) → Screen; indexes (TenantId, CinemaId) and filtered (TenantId, ScreenId) (same migration)
- `SeatStatusHistory` BIGINT (ScreenId, SeatId, SeatBlockId, OldStatus, NewStatus AVAILABLE/BLOCKED, Reason, Note, ByUserId, AtUtc); FK (TenantId, SeatId, SeatBlockId) → SeatBlock, so a history row can't point at another seat's block

### Movies
Migration `202612081000-movies`. Every table carries TenantId, joins `sec.TenantPolicy`, and
references its parents through composite `(TenantId, Id)` FKs; global refs are plain FKs.
- `Distributor` (Code + Name unique per tenant, Gstin (CHECK: 15 characters of the GSTIN pattern; the service also checks the check digit and, with a state, the state code), ContactName/Email/Phone, AddressLine, StateId → State, Remarks; master columns). The draft's `DistributorState` isn't built: the territory a distributor covers is per movie (`MovieDistributor.FilmTerritoryId`)
- `Person` (Code unique per tenant, Name, PhotoPath (upload entity `person`), Bio; master columns): cast & crew
- `Movie` (Code unique per tenant, FilmIndustryId (global, scope v2), Title, OriginalTitle, TagLine, Synopsis ≤1000, DurationMinutes 1–600, IntervalMinutes 0–60 default 15, EndCreditMinutes 0–60, CensorRatingId → CensorRating, ReleaseDate, FilmType REGIONAL/HOLLYWOOD/OTHERS for LBET by film type, DisplayOrder, TrailerUrl https only (CHECK); master columns). Indexes `(TenantId, ReleaseDate) INCLUDE (Title, IsActive)` and `(TenantId, Title)` for the list
- `MovieLanguage`, `MovieGenre`, `MovieVideoFormat` (→ global `MovieFormat` 2D/3D/IMAX…; named so it doesn't clash with that master), `MovieSoundFormat`: (MovieId, ref, SortOrder), unique per movie
- `MovieCredit` (MovieId, PersonId, CreditType ACTOR/DIRECTOR/PRODUCER/WRITER/MUSIC/CINEMATOGRAPHER/EDITOR/CREW, CharacterName (actors only, CHECK), SortOrder); unique (movie, person, credit type); `(TenantId, PersonId)` index for "person in use"
- `MovieDistributor` (MovieId, DistributorId, FilmTerritoryId → FilmTerritory, FromDate, ToDate ≥ FromDate or NULL = open, AgreementPath); unique (movie, territory, from date); overlapping periods for one territory are refused by the service; `(TenantId, DistributorId)` and `(TenantId, FilmTerritoryId)` indexes for "in use"
- `MovieShareTerm` (MovieDistributorId, WeekNo 0–52 where 0 = before release week 1, ShareBp 0–10000 basis points); the highest week's share applies to every later week, so a single week-0 term is a flat rate for the whole run
- `MovieCertificate` (MovieId unique, CertificateNumber, IssuedOn DATE, FilePath (upload entity `movie-certificate`, unique per tenant), FileName; D84; migration `202612221200-movie-certificate`)
- `MovieRebate` (MovieId, StateId → State, BenefitType TAX_FREE/TAX_REBATE, RebateBp 1–10000 (only for TAX_REBATE, CHECK), FromDate, ToDate NULL, NotificationRef, Remarks); unique (TenantId, MovieId, StateId, FromDate); D86; migration `202612221300-movie-rebate`
- `MovieMedia` (MovieId, MediaType POSTER/BANNER/STILL, FilePath (upload entities `movie-poster` for poster and banner, `movie-still` for stills), SortOrder); filtered unique index `UQ_MovieMedia_TenantId_MovieId_MediaType`: one POSTER and one BANNER per movie
- `MovieSalesChannel` (MovieId, SalesChannelId → SalesChannel, IsAllowed); no row = allowed; `(TenantId, SalesChannelId)` index for the FK
- `MovieCinemaSetting` (MovieId, CinemaId → Cinema, IntervalMinutes 0–60 override of Movie.IntervalMinutes); `(TenantId, CinemaId)` index for the FK
- Migration `202612091010-movies-tax-hardening` adds the two FK indexes, the Distributor GSTIN CHECK, the TaxPolicy CHECKs below and renames the two filtered unique indexes to the `UQ_` prefix
- `MovieTaxExemption`: not built; tax-free films are `MovieRebate` rows of type TAX_FREE (D86)

### Scheduling & pricing
Migration `202612301000-shows` (D90–D94). All tenant-owned with RLS and composite `(TenantId, …)` FKs.
There is no `PriceCard` table (D77).
- `Show` (CinemaId, ScreenId, MovieId, LanguageId, MovieFormatId, SoundFormatId NULL, CensorRatingId, ScreenLayoutId NULL until opened, BusinessDate `DATE`, StartsAtUtc, EndsAtUtc, DurationMinutes (the film's length when saved), IntervalMinutes (the cinema's own, else the film's), EndCreditMinutes, TrailerMinutes default 0, CleaningMinutes (copied from the screen), BookingOpensAtUtc NULL, BookingClosesMinutes from the start, negative = before it, default -10 (D126, migration `202612301070-booking-close`), Status DRAFT/OPEN/CLOSED/CANCELLED (the only state, provisional until Q38), IsSpecialShow, IsPaidPreview, OpenedAtUtc, HouseSeatsReleasedAtUtc, CancelledAtUtc, Remarks NVARCHAR(300) NULL, RowVersion)
  - CHECKs: `EndsAtUtc > StartsAtUtc`; `Status IN ('DRAFT','CANCELLED') OR (ScreenLayoutId IS NOT NULL AND OpenedAtUtc IS NOT NULL)`; `Status <> 'DRAFT' OR (ScreenLayoutId IS NULL AND OpenedAtUtc IS NULL AND HouseSeatsReleasedAtUtc IS NULL)`: a show taken off sale keeps nothing from the time it was open (D97); `CancelledAtUtc` is set exactly when the status is CANCELLED; minutes and booking window in range
  - FK (TenantId, CinemaId, ScreenId) → `UQ_Screen_TenantId_CinemaId_Id`, (TenantId, ScreenId, ScreenLayoutId) → ScreenLayout: the database checks that screen, cinema and layout belong together
  - overlap: checked under `sp_getapplock('screen:{TenantId}:{ScreenId}')` on real times, across business dates (D91; backoffice.md → One lock per screen); index `(TenantId, ScreenId, StartsAtUtc) INCLUDE (EndsAtUtc, CleaningMinutes, Status)`
  - `(TenantId, MovieId, StartsAtUtc)` for "a future show uses this film", `(TenantId, ScreenLayoutId, EndsAtUtc)` with Status and BusinessDate for "a show uses this version" and its last future show (migration `202612301030`)
- `ShowPrice` (ShowId, SeatCategoryId, PricePaise NULL = not priced yet, Price3dPaise NULL = the extra a 3D show adds to it (D124), RowVersion); unique (TenantId, ShowId, SeatCategoryId); CHECK each price NULL or ≥ 0
- `PriceHistory` BIGINT, insert-only by trigger, like `AuditLog` (ShowId, SeatCategoryId, OldPricePaise, NewPricePaise, OldPrice3dPaise, NewPrice3dPaise, Source MANUAL/COPY, ChangedByUserId, ChangedAtUtc); index (TenantId, ShowId, SeatCategoryId, ChangedAtUtc); written in the transaction of the price change
- `ShowSalesChannel` (ShowId, SalesChannelId, IsOpen); unique (TenantId, ShowId, SalesChannelId)
- `ShowSeat` — one row per seat of an opened show; sale state and block state are separate columns (D90); DDL in booking-engine.md.
  Built before the booking tables: `HoldId` and `BookingId` get their foreign keys in the booking migration (D105)
- `ShowOnlineQuota` (ShowId, SalesChannelId, SeatCategoryId, OpensAtUtc NULL, LimitSeats NULL, UsedSeats; CHECK `UsedSeats >= 0 AND (LimitSeats IS NULL OR UsedSeats <= LimitSeats)`, CHECK that OpensAtUtc or LimitSeats is set) — both kinds of `OnlineSeatRule`, fixed when the show opens (D97); unique (TenantId, ShowId, SalesChannelId, SeatCategoryId)
- `SeatBlock.CarriedFromId` BIGINT NULL → SeatBlock: a block copied to a new layout version, always naming the first original (D92, D97, proposed; Q23); filtered unique index (TenantId, CarriedFromId, SeatId) WHERE CarriedFromId IS NOT NULL

### Tax — see tax-engine.md (migration `202612091000-tax-policies`, all tenant-scoped with RLS)
- `TaxPolicy` (Scope INDIA/STATE, StateId only for STATE (CHECK), Name, Version (unique per scope),
  Status DRAFT/PUBLISHED, EffectiveFromUtc, EffectiveToUtc (CHECK > from), DateBasis SHOW/SALE
  (default SHOW, Q5), RoundingMode HALF_UP/HALF_EVEN/DOWN/UP (default HALF_UP, Q4), LBET columns
  LbetEnabled (STATE only, CHECK), LbetRateMode FIXED/BY_FILM_TYPE, LbetFixedRateBp, LbetMethod
  INCLUSIVE/EXCLUSIVE, LbetDeductCgst/Sgst/ServiceCharge/Tmc/Cess, Description, PublishedBy,
  PublishedAtUtc, RowVersion); CHECK `CK_TaxPolicy_LbetComplete` (a PUBLISHED policy with LBET
  enabled has rate mode and method, and FIXED has a fixed rate), CHECK
  `CK_TaxPolicy_DraftUnstamped` (a DRAFT has no PublishedAtUtc); filtered unique index `UQ_TaxPolicy_TenantId_Scope_StateId_Draft`: one DRAFT per (TenantId, Scope, StateId);
  lookup index (TenantId, Scope, StateId, Status, EffectiveFromUtc). LBET settings are columns,
  not the 1:1 `TaxPolicyLbet` table first sketched.
- `TaxPolicyGstSlab` (TaxPolicyId, FromPaise, ToPaise NULL = no upper limit, CgstBp, SgstBp);
  inclusive ranges; unique (policy, FromPaise); CHECK `CK_TaxPolicyGstSlab_EvenSplit`
  (SgstBp = CgstBp, each ≤ 2000; migration `202612091020-tax-slab-even-split`)
- `TaxPolicyComponent` (TaxPolicyId, ComponentType SERVICE_CHARGE/TMC/CESS, AmountPaise,
  AmountBasis NET/GROSS, LanguageId NULL = all languages); unique (policy, type, language)
- `TaxPolicyLbetRate` (TaxPolicyId, FilmType VARCHAR(20) like every enum column (widened from 10 in
  `202612091110-lbet-filmtype-width`), RateBp); unique (policy, film type)
- `ShowTaxRule` (CinemaId (composite FK), Version, AmountPaise, EffectiveFromUtc, EffectiveToUtc,
  Remarks, RowVersion); unique (cinema, version) and (cinema, EffectiveFromUtc)
- `State_Tax_Master` (D104; the client's name, columns and types, rupees and all; global, no RLS, no model): ticket tax
  rates per GST state code and price band, read only by the client's procedure `dbo.Calculate_Movie_Tax`
  (tax-engine.md → Client procedures)
- `ShowTaxCharge` (ShowId UNIQUE, TicketsSold, AmountPaise, ShowTaxRuleId): Week 4, with Show
- `MovieTaxExemption`: not built (D45h, Q7 asks which components "tax-free" waives)

### Booking & payments — see booking-engine.md / payments.md
Built in Week 5 (migration `202612301040-booking-tables`), the last three in Week 6 (`202612301100-payments`); `Customer` comes after Phase 1. Every table has `TenantId` and composite keys (D20); every
state is a CHECK; money is BIGINT paise.
- Every `PublicId` is unique per tenant: all requests find their row by it. `SeatId` on the hold and booking seats has **no** foreign key to `Seat`: the label is
  copied and the claim proves the seat is the show's, while a key would stop a layout version from ever being edited again after one expired hold.
- `GuestSession` INT (PublicId, IpHash, ExpiresAtUtc, IsKept = has a hold or booking; `(ExpiresAtUtc) WHERE IsKept = 0` for the clean-up job, `202612301080-old-rows`, D128): the buyer on our website until sign-up exists (D113)
- `Partner` (Name, PartnerType BMS/DISTRICT/POS/OTHER, SalesChannelId, AllCinemas, MaxHoldExtensions `TINYINT` 0–20 default 1 (D124, `202612301060-client-answers`), IsActive) and `PartnerCinema` (PartnerId, CinemaId): made now because holds and bookings point at it; its keys come in Week 8
- `SeatHold` BIGINT (ExtensionCount `TINYINT` = how often it was held longer (D124, `202612301060-client-answers`, which also moves `HOLD_TTL_SECONDS` from 480 to 600), PublicId, ShowId, SalesChannelId, Side, PartnerId / GuestSessionId (exactly one, CHECK), Status ACTIVE/CONVERTED/RELEASED/EXPIRED,
  ExpiresAtUtc, PaymentStartedAtUtc, SeatCount, TotalPaise, CustomerName, CustomerMobile, CustomerEmail, EndedAtUtc). Indexes: `(ExpiresAtUtc) WHERE Status = 'ACTIVE'` for the sweeper;
  `(EndedAtUtc) WHERE CustomerMobile IS NOT NULL AND Status IN ('RELEASED', 'EXPIRED')` for blanking contact details (`IX_SeatHold_EndedAtUtc_Contact`, `202612301110-hold-contacts`, D140);
  `(TenantId, ShowId) WHERE Status = 'ACTIVE'` for cancelling a show; unique `(TenantId, ShowId, GuestSessionId) WHERE Status = 'ACTIVE' AND GuestSessionId IS NOT NULL`;
  `(TenantId, GuestSessionId, Status) WHERE GuestSessionId IS NOT NULL` for the seats a guest holds and for cleaning up old sessions; unique `(TenantId, ShowId, Id)` for the keys of
  `ShowSeat` and `Booking`
- `SeatHoldSeat` (HoldId, SeatId, SeatLabel, SeatCategoryId, **amounts**): the price shown is the price charged. PK (HoldId, SeatId)
- `SeatHoldQuota` (HoldId, SalesChannelId, SeatCategoryId, Seats): the online places a hold took, given back once by whoever ends it (D97). PK (HoldId, SeatCategoryId); only for categories with a limit
- `Booking` BIGINT (PublicId, BookingCode unique per tenant, ShowId, HoldId **unique**, SalesChannelId, Side, PartnerId / GuestSessionId, PartnerRef (unique per
  partner `WHERE PartnerRef IS NOT NULL`), CustomerName, CustomerMobile, CustomerEmail, Status CONFIRMED/CANCELLED, SeatCount, TotalPaise, SellerLegalName and SellerGstin (as they were at the sale, `202612301090-booking-seller`), ConfirmedAtUtc, CheckedInAtUtc, CancelledAtUtc,
  CancelReason, CancelledBy, EmailDueAtUtc = an email about it has to be queued (default now, empty once the job has seen it; `202612301300-booking-emails`, D143)). Index `(TenantId, ShowId, Status)`: "does this show have bookings?"; `(TenantId, CustomerMobile)` where it isn't NULL for the search (`202612301120-booking-search`, D141); unique `(TenantId, ShowId, Id)` for `ShowSeat` and `BookingSeat`, and `(TenantId, HoldId, Id)` for `Payment`
- `BookingSeat` BIGINT (BookingId, ShowId, SeatId, SeatLabel, SeatCategoryId, **amounts**, Status CONFIRMED/CANCELLED); `UQ_BookingSeat_Show_Seat (ShowId, SeatId)
  WHERE Status = 'CONFIRMED'` is the last safety net against double booking; unique `(TenantId, BookingId, SeatId)`
- **amounts**, the same columns on both seat tables: PricePaise, CgstPaise, SgstPaise, ServiceChargePaise, TmcPaise, CessPaise, LbetPaise, NetPaise,
  RoundingPaise, TaxableBasePaise, RebatePaise, PayablePaise, GstStateCode, LanguageCode, RebateApplicable, TaxProvider, TaxedAtUtc (tax-engine.md →
  Snapshot). CHECK: `Cgst + Sgst + ServiceCharge + Tmc + Cess + Lbet + Net = Price`, and payable = price less rebate. `NetPaise` already contains the
  rounding; `RoundingPaise` (signed) only says how much, and is **not** added again
- `Payment` BIGINT (PublicId, HoldId, BookingId, Provider CASHFREE/PARTNER/OFFLINE, PaymentGatewayConfigId, GatewayOrderId, GatewayPaymentId, DuplicateOfId, PaymentModeId, Reference, Status
  CREATED/PENDING/FAILED/EXPIRED/CAPTURED, Outcome BOOKED/REFUND_DUE, OutcomeReason, Currency, AmountPaise, DiscountPaise, CapturedPaise, CapturedCurrency, CaptureSeenAtUtc, Method, OrderRequestedAtUtc,
  OrderExpiresAtUtc, NextCheckAtUtc, LastCheckedAtUtc, FailedTries, LastError; `202612301100-payments`). `AmountPaise` is what the customer pays; `DiscountPaise` was taken off before (vouchers, D142).
  Unique `(TenantId, HoldId) WHERE Status IN ('CREATED', 'PENDING')`: one live payment per hold; unique `(TenantId, HoldId, Id)` and `(TenantId, Id, Outcome)` for the keys of a duplicate and of `Refund`; unique `(TenantId, BookingId) WHERE BookingId IS NOT NULL`; unique
  `(TenantId, Provider, GatewayOrderId) WHERE GatewayOrderId IS NOT NULL AND DuplicateOfId IS NULL`; unique `(TenantId, Provider, GatewayPaymentId)` where it isn't NULL; `(NextCheckAtUtc)` where it isn't NULL (D116);
  `(TenantId, CreatedAtUtc) WHERE NextCheckAtUtc IS NOT NULL AND FailedTries >= 5` for the payments that need attention (`IX_Payment_TenantId_Attention`, D141).
  The CHECKs: payments.md → Rules for the payment tables
- `PaymentWebhookEvent` BIGINT (PaymentGatewayConfigId, Provider, EventId, EventType, GatewayOrderId, Receipt, ReceivedAtUtc, ProcessedAtUtc, NextTryAtUtc = when the job takes over, 20 seconds after it came, empty once it is processed or
  given up); unique `(TenantId, Provider, EventId)`; `(NextTryAtUtc)` where it isn't NULL; `(ReceivedAtUtc)` for the clean-up
- `Refund` BIGINT (PublicId, PaymentId **unique**, PaymentOutcome (always REFUND_DUE, part of the foreign key, so a payment with a ticket can't get a refund), AmountPaise, Status PENDING/SENT/SUCCEEDED/FAILED/SETTLED_OUTSIDE, Attempt, GatewayRefundId, NextAttemptAtUtc, FailedTries, LastError, CompletedAtUtc, SettledOutsideRef,
  SettledOutsideBy, EmailDueAtUtc as on `Booking`): only for a payment that got no ticket (D107); the reason stands on the payment. `(NextAttemptAtUtc)` where it isn't NULL; `(TenantId, Status, CreatedAtUtc)` for the staff's list (D141)
- `Customer` (Email unique per tenant, PasswordHash, Name, Mobile, Status), with sign-up; `SeatHold` and `Booking` then get a `CustomerId`
- `IdempotencyKey` (TenantId, PrincipalKey, Scope, Key, RequestHash, Status IN_PROGRESS/DONE, ResponseCode, ResponseBody, ExpiresAtUtc) UQ (TenantId, PrincipalKey, Scope, Key); `IX_IdempotencyKey_ExpiresAtUtc` for the purge job (D14)

### Vouchers
Built in Week 7 (migration `202612301200-vouchers`, D142). There is no table of uses: `SeatHold` names the code.
- `Voucher` INT (Name unique per tenant, CodeType SHARED/GENERATED, DiscountType FLAT/PERCENT, ValuePaise or PercentBps, MaxDiscountPaise, MinOrderPaise, ValidFromUtc, ValidToUtc, UsesPerCode (always 1 for GENERATED), PerCustomerLimit, IsActive)
- `VoucherCode` INT (VoucherId, Code unique per tenant, binary collation, only A–Z, 0–9 and hyphens)
- `VoucherScope` (VoucherId, and exactly one of CinemaId, MovieId, SeatCategoryId): no row of a kind = all of them
- `SeatHold` has VoucherId, VoucherCodeId and DiscountPaise (all or none, CHECK); `(TenantId, VoucherCodeId)` and `(TenantId, VoucherId, CustomerMobile)` count the uses. `Booking` has DiscountPaise. `TotalPaise` stays the price before the discount on both

### Email
- `EmailOutbox` BIGINT (TenantId NULL for platform mail (D15), To, TemplateKey, PayloadJson (`{}` for booking emails: their text is made from the booking when they are sent), BookingId / RefundId = what it is about, NotAfterUtc = the show's end, Status PENDING/SENT/FAILED/SKIPPED (= not sent on purpose), Attempts, NextAttemptAtUtc, LastError, SentAtUtc). Unique `(TenantId, BookingId, TemplateKey)` and `(TenantId, RefundId)` where they aren't NULL: no email twice (`202612301300-booking-emails`, D143)
- No table for templates: they are code (D143). The switches are rows of `TenantSetting` (`EMAIL_<kind>`)

### Partner
- `Partner`: above, with the booking tables
- `PartnerApiKey` (PartnerId, KeyPrefix, KeyHash, SigningSecretEncrypted, AllowedIps, RateLimitPerMin, HoldTtlSeconds, ExpiresAtUtc, RevokedAtUtc)
- `PartnerRequestLog` BIGINT (PartnerId, Method, Path, Status, LatencyMs, RequestId, AtUtc)

### Inventory — see inventory.md

## Index rules

- Every lookup index on tenant data starts with `TenantId`.
- Index the exact predicates of hot queries. Known hot paths:
  - show listing: `Show (TenantId, CinemaId, BusinessDate, StartsAtUtc) INCLUDE (ScreenId, MovieId, Status)` (migration `202612301010-show-list-index`)
  - shows on sale, for the closing and house-seat jobs: filtered `Show (StartsAtUtc) WHERE Status = 'OPEN'` (migration `202612301020-open-shows-index`)
  - a film's shows on one date in every cinema (public list): filtered `Show (TenantId, MovieId, BusinessDate, StartsAtUtc) INCLUDE (CinemaId, EndsAtUtc) WHERE Status = 'OPEN'` (migration `202612301050-film-shows-index`)
  - a cinema's shows on one date (public list): filtered `Show (TenantId, CinemaId, BusinessDate, StartsAtUtc) INCLUDE (MovieId, EndsAtUtc) WHERE Status = 'OPEN'` (`IX_Show_TenantId_CinemaId_BusinessDate_Open`, migration `202612301080-old-rows`)
  - movies now showing in a city: `Show (TenantId, BusinessDate, MovieId) INCLUDE (CinemaId)` + `Cinema (TenantId, CityId)`
  - seat map: `ShowSeat (ShowId) INCLUDE (SeatId, Status, HoldExpiresAtUtc)` — clustered on (ShowId, SeatId) is better; see booking-engine.md
  - hold sweeper: filtered `SeatHold (ExpiresAtUtc) WHERE Status = 'ACTIVE'`; their seats are then found through `SeatHoldSeat` and the clustered key of `ShowSeat`, which has no index on hold, booking or expiry (D118)
  - customer bookings: `Booking (TenantId, CustomerId, CreatedAtUtc DESC)`
- FK columns get an index unless already the leading column of another index. Exception:
  `RefreshToken.UserId` has only the filtered `IX_RefreshToken_UserId_Live` (D87): every lookup is for
  live tokens, and users are never deleted.
  The show tables have none for SeatCategoryId, SalesChannelId and the shared lists (language, formats, rating):
  those rows are never deleted, every query starts from the show, and `ShowSeat` would pay for one on every seat.
  The same for the partner, hold and booking tables (partner, channel, category, `PartnerCinema.CinemaId`): an index would cost a write on every hold, and for the gateway account, the first payment of a duplicate and the payment mode on the payment tables.
  `VoucherScope` has none for its cinema, film and category: they are never deleted, and every read starts from the voucher. Its rows are replaced on each change, so it has no audit columns.
- Add an index **with** the query that needs it, in the same PR, and note it here
  if it's a hot path.

## Migrations

The generated schema picture lives in [`db/`](../db/README.md): `schema.dbml` (diagram) and
`backup/schema.sql` (schema backup). Run `npm run db:export` after every migration and commit both
files with it. CI fails if they drift from the migrations.

- `sec` schema: created by `packages/db/scripts/create-logins.sql` (sysadmin, owner dbo);
  `cbp_migrator` then needs no IMPERSONATE. Background-job indexes that don't lead with TenantId:
  `IX_IdempotencyKey_ExpiresAtUtc`, `IX_RefreshToken_ExpiresAtUtc`, `IX_PasswordResetToken_ExpiresAtUtc`
  and filtered `IX_EmailOutbox_UpdatedAtUtc_Finished` (purges, D62) and filtered
  `IX_EmailOutbox_NotAfterUtc`, `IX_Booking_EmailDueAtUtc` and `IX_Refund_EmailDueAtUtc` (booking emails, D143), filtered `IX_GuestSession_ExpiresAtUtc_NotKept` and `IX_Show_EndsAtUtc_NotPurged` (clean-up, D128) and filtered
  `IX_SeatHold_ExpiresAtUtc_Active` (expired holds) and `IX_SeatHold_EndedAtUtc_Contact` (contact details, D140). IdempotencyKey's PK and ExpiresAtUtc index use
  `OPTIMIZE_FOR_SEQUENTIAL_KEY = ON` (insert hot spot, A5.7).
  FK-support indexes on a **global** parent (`IX_Area_CityId`, `IX_Territory_StateId`,
  `IX_CompanyGst_StateId`, `IX_Company_*Id`, …) don't lead with TenantId either; they exist only
  for the FK check on the global row. Global masters are never hard-deleted, so they are optional:
  new tables may skip them (Cinema does).
- Pattern CHECKs (`LIKE '[0-9]…'`) carry `COLLATE Latin1_General_BIN2`, so ranges never match
  look-alike characters under a non-binary database collation.
- Collation (Q22): use a Windows collation such as `Latin1_General_100_CI_AS`. Sequelize binds
  strings as NVARCHAR; under a `SQL_*` collation that turns seeks on VARCHAR key columns
  (`Code`, `Pan`, `Gstin`, `FilePath`) into scans. Enforced (A4.3): services check the
  collation at boot (`assertDatabase`, which also checks the logins); a `SQL_*` collation stops a production start and is a
  warning elsewhere. A production service waits until the database answers and doesn't listen before the
  checks have passed; a refused login stops it after a minute (D105). `npm run pipe` creates its database with `Latin1_General_100_CI_AS`. Hot raw
  lookups also `CAST` their string parameters to the column type (one character wider for
  VARCHAR, so an over-long value finds nothing instead of a truncated match): idempotency keys,
  token hashes, `TenantDomain.Host`.

- File: `packages/db/migrations/YYYYMMDDHHMM-<kebab-description>.js`.
- **Re-runnable:** guard each DDL with an existence check (`sys.tables`,
  `sys.columns`, `sys.indexes`, `sys.check_constraints`).
- **Never edit a merged migration**; add a follow-up. A new stamp sorts after every migration on
  origin/master (static test, A4.2). CI (docs job) and `npm run pipe` (docs gate) fail when a
  migration on master is changed, renamed or deleted (`.github/scripts/migrations-check.sh`, F12).
  They also fail when `migrationHelpers.js` or `migrationRls.js` in `packages/db/src` changes, because that changes what every
  old migration builds on a new database (D96). Add a new helper instead; if the change is meant and
  safe, put the label `migration-helpers` on the PR (locally `MIGRATION_HELPERS_OK=true`, then `npm run pipe`).
- **Collation:** every database is created `COLLATE Latin1_General_100_CI_AS` (CI, scratch-db.js)
  and a production boot refuses a `SQL_*` collation (`assertCollation`; elsewhere a warning).
- **Data pre-checks run under Bypass** (`runBypassed`, `replaceCheck`): a plain `COUNT(*)` from
  the migrator sees no tenant rows. Replacing a constraint drops and re-adds it in one
  transaction, so a failure leaves the old one in place (A4.4).
- **down()** must throw instead of dropping a table/column that holds rows. Never
  run `down()` against production. Row counts come from `sys.partitions` (D23) —
  `COUNT(*)` under RLS would see zero rows.
- Helpers: `packages/db/src/migrationHelpers.js` (`createTable`, `createIndex`,
  `addConstraint`, `addTenantRls`, `dropTablesIfEmpty`). DDL is static SQL in the
  migration file; existence checks take names as replacements.
- Use `sp_rename` for renames (keeps data, indexes, FKs). Moving a table to another schema is not
  possible with the migration login (it needs CONTROL on the table): create the new table, copy the
  rows with their ids, point the foreign keys at it under their old names and drop the old one, in one
  transaction (`202612251000-client-geography`). For a table under RLS, `dropPredicatesSql`
  (`packages/db/src/migrationRls.js`) takes it out of the policy in that same transaction.
  A guarded rename must also handle both names existing: an earlier migration re-run after the
  rename recreates the old name (its guard checks the old name), so drop the old copy instead of
  keeping a duplicate (see `renameIndex` in `202612091010-movies-tax-hardening.js`).
- Name every constraint and index explicitly — no auto-generated names.
- Large data changes run in batches, not one giant UPDATE.
- A new tenant table is added to `sec.TenantPolicy` in the **same** migration that creates it
  (`addTenantRls`). Changes to the predicate function itself go in their own migration.
- Add new required columns as NULL → backfill → NOT NULL across steps.

CI and `npm run pipe` also restore `db/backup/schema.sql` into an empty scratch database
(`scripts/db/scratch-db.js check-restore <name>`), so the backup is known to run (D87).

### Loading the client's address data (D103)

`packages/db/scripts/load-client-masters.sql` copies the full city list, districts, PIN codes, areas and villages (about
1.6 million rows, 1–2 minutes) from the client's database. The DBA runs it once per environment, after `db:migrate` and
`db:seed`, with a Windows login that is `db_owner` of ours (or `db_datareader`, `db_datawriter` and `db_ddladmin`) and
`db_datareader` of theirs, both databases on the same instance:

```
sqlcmd -S <server> -E -b -d cbp -v Source="CinemaERP" -i packages/db/scripts/load-client-masters.sql
```

It only reads the source and only adds rows here, keeping the client's ids. Run again, it adds what is missing; it does
not update rows we already have, so a later review of a PIN on their side needs a new step (Q48). It stops before writing
anything when our states or countries have other ids (a database seeded before D100: rebuild it) when we hold a
different row under one of their ids, or when a city added here has the LGD code or city code of one of theirs (clear it on
ours and run again); a city that only shares a name is printed as a warning. A stopped run is finished from the same backup. The application works without this data: the PIN lookup then finds nothing and
addresses are filled by hand. The integration tests run the same script over a small made-up source
(`scripts/integration/clientMasters.js`); no client rows are in git beyond the seeded sample.

### Audit migrations that need a maintenance window

- `202612301400-two-gstins` (D144): stop backoffice and booking, migrate, then start the new version of both. The old backoffice
  saves the GST tab without the main mark, and bookings of that company would then carry no GSTIN until the tab is saved again; the
  old booking finds two sellers once a company has two GSTINs in a state, and its confirms fail; the new one needs the column.
- `202612301300-booking-emails` (D143): at a quiet hour, or with the services stopped. It adds a column and an index to `Booking` and `Refund`
  and foreign keys to them, which wait for running sales and hold up new ones for that moment. Migrate before the new version starts: cancelling a show needs the column.
- `202612301200-vouchers` (D142): stop the services first once there are many holds. Its new columns, checks and indexes lock `SeatHold` and
  `Booking` while they read them.
- `202612301040-booking-tables` (D113): stop the services first when many shows are open. Adding the two foreign keys to `ShowSeat` reads and
  locks the whole table. A seat that already names a hold or booking (none can, before this version) stops it with a message.
- `202612291000-client-tax-procedure` (D104): no window needed. Afterwards the DBA loads the tax rates
  (`packages/db/scripts/load-client-tax-rates.sql`), then `TAX_PROCEDURE` is set and backoffice restarted.
- `202612271000-client-company-lists` (D102): stop the services, take a backup (`down()` refuses), re-run
  `create-logins.sql` (it adds the `System` schema), migrate, start the new version. `-` in cinema type and sales
  channel codes becomes `_`, and the box office channel's code `POS` becomes `BOXOFFICEPOS`. It stops without changing
  anything when that would give two rows of one company the same code or name: rename one and re-run.
- `202612261000-client-shared-lists` (D101): stop the services and take a backup first, since `down()`
  refuses. Each company's tiers, ratings, regions, film territories and payment modes are matched to the
  client's rows by code, then name. It stops without changing anything when a cinema, a film's
  distributor terms or a territory's list of states use a row with no match (our default rating C+ has
  none), or when two film territories of one company match the same row: choose a listed one, or clear the
  territory's states, and re-run. Unused rows with no match are dropped. Payment modes start with the
  client's settings; ours are dropped.
- `202612251000-client-geography` (D100): stop the services and take a backup first, since `down()`
  refuses. Re-run `create-logins.sql` (it adds the `Master` schema), migrate, seed, start the new
  version. It stops without changing anything when a
  country has no currency or time zone, or a row breaks one of the client's rules (SQL Server names the
  rule): fix the row and re-run.
- `202612241000-create-permission` (D99): stop the services, migrate, start the new version. The new code
  can't read roles without the column, and a role saved by the old code meanwhile would lose create.
- `202612091210-rls-bypass-users` drops and re-creates the security policy in one transaction
  (`LOCK_TIMEOUT` 30 s): for that moment every tenant table is locked. Run it with the services
  stopped, after `cbp_system` exists (`create-logins.sql`) and `DB_SYSTEM_USER` is set.
- `202612091230-integrity-indexes` adds persisted `TenantKey` columns, which rewrite every `User`,
  `RefreshToken` and `PasswordResetToken` row, and builds FKs that scan the token tables (purge
  expired tokens first on a large database). Afterwards DML on those tables needs the default
  `ANSI_NULLS`, `ANSI_PADDING`, `ANSI_WARNINGS`, `ARITHABORT`, `CONCAT_NULL_YIELDS_NULL` and
  `QUOTED_IDENTIFIER` ON (indexed computed columns, filtered indexes). The `tedious` driver sets
  them; `sqlcmd` needs `-I`.

## Querying rules (anti-N+1, anti-injection)

1. No `await` of a query inside `for`/`map` over rows. Collect ids → one query →
   build a `Map`.
2. `include` only what the response needs; use `separate: true` for has-many
   includes on paginated lists (avoids row explosion + broken LIMIT).
3. Always `attributes: [...]`. Never return a model with secrets (`PasswordHash`,
   `*Encrypted`) — models define `defaultScope` excluding them.
4. `sequelize.query(sql, { replacements, type: QueryTypes.SELECT })` only. No
   template strings with variables in SQL. ESLint rule bans it
   (`no-restricted-syntax` on TaggedTemplate/TemplateLiteral passed to `.query`).
   `replacements` are written into the SQL text, so every value is a new plan. Statements that run on
   every request or carry a large JSON list use `bind` instead: real parameters, one plan. One
   statement can't mix the two, and `bind` sends strings as `NVARCHAR`, so use it for ids, hashes and
   JSON, not to search `VARCHAR` columns (D87).
5. Dynamic `order`/`where` from requests is mapped through an allow-list
   (`{ name: ['Name', 'ASC'], newest: ['CreatedAtUtc', 'DESC'] }`); unknown → 400.
6. Never pass a request object directly as a `where` (operator injection via
   `{"$gt": …}`-style payloads). Joi strips unknown keys and validates scalar types.
7. Heavy reads (seat maps, reports) may use hand-written parameterised SQL —
   faster and clearer than a deep ORM include.
8. **Query-count tests:** `@cbp/db/test/queryCounter` hooks Sequelize's `afterQuery` (D21);
   every paginated list has a real-SQL test (`services/backoffice/tests/lists.int.test.js`, A6.2)
   asserting the same statements for `pageSize=1` and `pageSize=100`, and that file fails when a
   paginated GET in the spec has no such test.
9. **"Parent must be active / child must not exist" checks are lock-based** (D40). The
   database runs `READ_COMMITTED_SNAPSHOT`: a plain read sees a snapshot and takes no locks,
   so "deactivate a parent" and "create a child that references it" could both commit. Every
   such check uses `LOCK` from `@cbp/db` (`packages/db/src/locks.js`):
   - **Writer of a child** reads each *tenant-scoped* parent it depends on with `...LOCK.HOLD`
     (`WITH (HOLDLOCK)`: shared lock held to commit). Global refs (City, State, TimeZone…)
     stay unlocked: tenants can't deactivate them. Read the parent with HOLD even when the
     reference didn't change if a parent-side rule depends on it (cinema → brand/company).
   - **Deactivator / locker** does the RowVersion compare-and-set `UPDATE` *first* (X lock;
     new HOLD readers now wait), *then* looks for children with `...LOCK.COMMITTED`
     (`WITH (READCOMMITTEDLOCK)`: committed rows, waits for in-flight writers) and throws on
     a hit so the whole transaction rolls back.
   - In the generic master pattern: `checkRefs` (HOLD on tenant refs), `assertNotInUse`
     after the CAS (`usedBy`), and `config.lockedChecks` for rules such as the brand → company
     lock and the company PAN lock. Tests: call order in `masters.locking.test.js`; the
     two-connection race, both orders, in `masters.locking.int.test.js`.
   - A lock cycle is resolved by SQL Server choosing a deadlock victim (error 1205); the
     request fails and can be retried. Keep these transactions short.
