# Back office (`services/backoffice`)

All admin APIs except inventory. Base path `/api/admin`. Platform-admin APIs
under `/api/admin/platform`.

Mockups for every screen are in `docs/reference/mockups/`. They show more
fields than the draft DB has; use the mockup field list, our naming conventions,
and drop anything the scope excludes.

## Tenant & users
- `POST /platform/tenants` — create tenant (code, name, default time zone, support email,
  primary/secondary colours, up to 10 customer-app hosts) + first `tenant_admin` + seed system
  roles and default settings (emails need no seed: their templates are code, D143). Platform
  admin only. Audited. `GET /platform/tenants` lists them and `GET /platform/tenants/:id` reads
  one with its domains and settings. The first admin's
  email, name and password are in the request, and they can sign in at once (D95).
- `POST /platform/tenants/:id/admin-password` — `{ email, newPassword }`, 204: a new password for a
  `tenant_admin` of that tenant who forgot theirs (their peers can't set it). Anyone else, or
  another tenant's admin → 404. Ends their sessions. Audited. API only: there is no screen for it.
- **Not built yet** (A6.7; roadmap Week 5):
  - `TenantDomain` management after creation (add/remove hosts); today the hosts are set
    only in `POST /platform/tenants`.
  - Tenant branding API: logo upload (the `tenant-logo` upload entity stays disabled until
    then) and changing the colours (used by the `apps/web` theme).
- Settings (`GET` and `PUT /api/admin/settings`, module Settings, D140): `holdMinutes` (1–60), `maxSeatsPerBooking` (1–50, online only),
  `maxHeldSeatsPerAddress` (1–1000) and `businessDayStartHour` (0–23, the default of a new cinema), rows of `TenantSetting` read and saved as one record.
  - The defaults are seeded with the tenant; a missing row shows its default and is made by the first save. The ranges are `TENANT_SETTING_LIMITS`, and
    `readTenantSetting` (`@cbp/common/tenantSettings`) reads a stored value the same way for the booking engine and for this screen.
  - `rowVersion` is the highest `RowVersion` of the rows. A save locks the `Tenant` row first, so two saves at once give one winner and one 409 `STALE_WRITE`.
  - `maxHeldSeatsPerAddress` below `maxSeatsPerBooking` is 400. Staff limited to some cinemas read only (403 on save). Audited as `SETTINGS_UPDATED`.
  - A new `businessDayStartHour` needs active business hours that start then (master `CinemaBusinessHours`), else 400: a new cinema takes them as its default.
    Business hours switched off later don't block the other settings. A save that changes nothing writes nothing, no audit row either.
  - A stored hold time that isn't whole minutes is shown rounded and stays as it is until the minutes are changed.
- Users (`/api/admin/users`, module Users, D41): paginated list (search name/email,
  filter status/role/cinema), get, create, update (name, email, mobile), activate /
  deactivate, set password, `PUT /:id/roles`, `PUT /:id/cinemas`,
  `GET /assignable-roles`. Every write is audited.
  - Create takes `password` (D95): policy errors are 400 on `body.password`; the user can sign in
    at once. `POST /:id/reset-password` takes `{ newPassword, rowVersion }`, answers the user and
    ends their sessions; it also clears the login lock. Never your own (403: change it with your
    current one) and never a `tenant_admin`'s (403: a platform admin does it).
  - Changing another user at all (details, email, status, password, roles, cinemas) needs
    every permission that user holds (403), so a weaker admin can't set a stronger user's
    password or email. An email change ends the user's sessions (A2.1). The roles of the user being changed are read with `LOCK.HOLD`, so a concurrent edit
    that strengthens one of them waits or is seen (A31).
  - Changing your own email needs `currentPassword` (400 on `body.currentPassword` when
    missing or wrong). It is checked like a login: counted against the account lock (D54)
    before the password is compared. Nobody changes another `tenant_admin`'s email (403):
    a tenant admin changes their own (D55). Changing your own password
    (`POST /auth/change-password`) uses the same check.
  - Cinema-restricted callers see only the cinemas they share with a user in its `cinemaIds`
    (A4).
  - Create, update and set password are limited together to 200 per hour per staff member, and to 30 refusals that could be used to guess (429, A2, D128).
  - Deactivation revokes every refresh token in the same transaction
    (`RevokedReason ADMIN`).
  - Nobody changes their own roles, cinemas or status (403).
  - Nobody grants **or removes** a role holding a permission they don't hold (403).
  - Cinema-restricted callers see users that share one of their cinemas, manage only users
    entirely inside their cinemas who hold no tenant-wide role, assign only their cinemas
    (a new user needs at least one) and never grant or remove a tenant-wide role.
  - The last active `tenant_admin` can't be deactivated or lose the role: 409 `LAST_ADMIN`
    (lock-based: the tenant's `tenant_admin` role row is the mutex, database.md rule 9).
  - Email is unique platform-wide (D13): 409 `DUPLICATE` `field: email`, no tenant hint.
- Roles (`/api/admin/roles`, module Roles, D41): list/get with the grid
  `{ Module: [actions] }`; system roles read-only (403); custom roles create / update
  (whole grid) / delete (`?rowVersion=`). Edit or delete needs read. The caller must hold
  every permission of the role before and after the change and must not hold the role.
  Role writes need a tenant-wide caller (403 for cinema-restricted users: roles are shared
  by every cinema).
  Delete only while nobody holds it (409 `IN_USE`, lock-based). Audited.

## Masters
Simple CRUD with search + pagination + `IsActive` toggle + RowVersion.
Global ones (Country/State/City/Currency/TimeZone/Language/Genre/CensorRating/
formats/UnitOfMeasure/ProjectionType/FilmIndustry/Bank/PaymentGateway) are editable only by
platform admin; tenants read them:
- `GET /api/admin/global-masters/<key>` (+ `/:id`): any signed-in staff user (D36),
  paginated; filters `states?countryId=`, `cities?stateId=`, `censor-ratings?countryId=`,
  `units-of-measure?dimension=`.
- `/api/admin/platform/masters/<key>`: the full generic CRUD for platform admins, run
  under `withSystemContext`, audited with no tenant. A time zone's IANA name can't change
  after creation (tenants and cinemas store it).

Tenant masters: Area, Territory, Company (+ GST per state, contacts, documents), Brand, CinemaType,
SalesChannel, SeatCategory, Distributor.

Shared with every company since D101, so edited by platform admins like Country and State
(`cinema-tiers`, `cinema-grades`, `cinema-territories`, `film-territories`, `payment-modes` under
`/global-masters` and `/platform/masters`): a cinema still picks its tier, grade (`cinemaRatingId`) and
territory (`regionId`). A grade has its own place in the order (`displayOrder`); a payment mode must be
allowed online or offline.

Also shared (D102):
- `business-hours`: when the business day starts, a whole hour (`startTime` `HH:00`), and a default interval in
  minutes (kept for the client; nothing uses it yet). The start can't change while any company's cinema uses the
  row (400 `any.locked`): add another row and pick it on the cinema.
- `modules`: what a sales channel can sell (`isSalesModule`), today `TICKETING` and `FNB`. The code can't change
  (400 `any.immutable`), because channels list modules by code.

### PIN code lookup (D103)

`GET /api/admin/address/pincodes/:pin?page&pageSize`, any signed-in staff user: the areas of a PIN code by name, each with
its state, district, and city and village where known. Only rows the client has reviewed (active all the way) are
returned; an unknown or unreviewed PIN is an empty page, not a 404, and a PIN that isn't six digits is 400. It is a help
for filling forms: saving an address does not check the PIN against it. Today about 11,900 PINs have a reviewed area
and only 3,100 of them a city, and some large cities are still missing (Q48).

The shared cities list also takes `?ids=3,8` (up to 100): the names for one page of another list, in one request.

Only tenant-wide staff change these lists, the seat category icons, the states of a film territory and brands (D105; 403 for
staff limited to some cinemas, who may read them): every cinema uses them. Distributors and people are not among them: whoever may edit films may change them (D124).

Simple tenant masters are mounted at `/api/admin/masters/<key>` (`areas`,
`territories`, `cinema-types`, `seat-categories`, `sales-channels`) with `Masters:read` / `Masters:create` / `Masters:edit` (D99). Configs:
`services/backoffice/src/masters/tenantMasters.js`. Specifics:
- `film-territories/:id/states`: `GET` and `PUT { rowVersion, stateIds[] }`. The
  territory is shared, the mapping is each company's own (D101). The PUT replaces it in one transaction;
  `rowVersion` is a fingerprint of the mapping, so a save from an older one is 409 `STALE_WRITE`.
- `sales-channels`: system rows (`isSystem`, seeded at tenant creation, D35) keep name,
  code and type (400) and can't be deactivated (409 `CONFLICT`, `details.reason =
  SYSTEM_ROW`). Only the description and the modules are editable. `isSystem` is never accepted from clients.
  System codes are reserved: no other channel may be created with one or re-coded to one
  (400 `any.reserved`). An ordinary channel that already holds a code a later release reserves
  stays editable as long as it keeps that code.
  `allowedModules` (D102) lists codes of active sales modules (400 `ref.invalid` otherwise; one retired later may
  stay); it is required, so a save can't empty it by accident. Only a channel with `TICKETING` can be opened on a show (Scheduling).
- `cinema-types`, `sales-channels`: codes take capital letters, digits and `_` only (the client's rule, D102). A new
  company starts with the client's five cinema types.
- `seat-categories`: `colorHex` normalised to upper-case `#RRGGBB`; default sort `sortOrder`;
  `showOnline` (offered on online channels; POS sees every category); `iconSha256` read-only.
  Seat icon (scope v2, D80): `PUT /:id/icon` (multipart `file`, JPEG/PNG/WebP ≤ 1 MB, re-encoded
  to a 128×128 WebP ≤ 64 KB stored in the database; `If-Match: <rowVersion>`, stale → 409),
  `GET /:id/icon` (WebP, `ETag` = iconSha256, `If-None-Match` → 304; no icon → 404),
  `DELETE /:id/icon` (`If-Match`). Masters:edit to change, Masters:read to read; audited.

Company and Brand (`masters/companyMasters.js`) use the same pattern at
`/api/admin/masters/companies` and `/api/admin/masters/brands` (`Masters:read` / `Masters:edit`):
- Company: `pan` required (`AAAAA9999A`, unique per tenant); `cin` is a 21-character CIN,
  or an LLPIN (`AAA-9999`) when `companyType = LLP`; `tan` and `fssaiNumber` format-checked
  (`@cbp/common/india`). Registered/communication addresses: a city must belong to the
  chosen state; `commSameAsRegistered` (default true) copies the registered address.
  `logoPath` must be this tenant's `company-logo` image (else 404). The PAN can't change
  while GST registrations or a cinema GSTIN override exist (400 `any.locked`): every GSTIN
  embeds it (D37).
- Only tenant-wide users write a company or its tabs (F10, D89; 403 for cinema-restricted staff, who
  may read it): its PAN and GSTINs feed the tax of every cinema it operates.
- Company tabs, each `GET` + `PUT { rowVersion, items[] }` on `/companies/:id/<tab>`.
  A PUT replaces the tab's rows in one transaction and compare-and-sets the company's
  RowVersion (same as film-territory states), so ids change on every save (D37):
  - `gst` (≤ 40): `stateId`, `gstin`, `registrationType`, `registeredOn`, `isActive`, `isMain`. The
    GSTIN check digit must match and its state code be 01–38, 97 or 99 (never 00); its first
    two digits must equal the state's
    `GstStateCode`; its PAN part must equal the company PAN. A
    GSTIN is unique per tenant. A company can have several in one state (D144). A state with active GSTINs has exactly
    one main one, the seller on its bookings: none or two is a 400 on `isMain` of the row. The only active GSTIN of a
    state becomes main by itself, and an inactive one never is. A GSTIN of this list that a cinema has chosen (active
    cinema or not) can't be removed or deactivated: 400 `any.locked` naming the cinemas.
  - `contacts` (≤ 20): name, designation, email, phone, mobile, `isPrimary` (at most one).
  - `documents` (≤ 30): `documentType`, `filePath` (an uploaded `company-document` PDF of
    this tenant, not attached to another company), `fileName`, `expiresOn`. Files dropped
    from the list are deleted after the commit.
  - `GET /companies/:id/documents/:documentId/download` (`Masters:edit`, D37): streams the PDF
    as an attachment with `no-store`, `nosniff` and a sandbox CSP, and no `ETag` /
    `Last-Modified` (streamed by the route, not `sendFile`, which adds them and refuses an
    folder under a dot-directory). Every download is audited (`DOCUMENT_DOWNLOADED`, D96). The name is visible text (no control or bidi
    characters), and the download name never collapses to a dotfile. Another tenant's
    company or document → 404.
  - **What readers see (D96):** staff with `Masters:read` but not `Masters:edit` get the PAN and the
    contacts' email and phones shortened (`••••••939F`, `a•••@example.com`), and `filePath: null`.
- Deactivating a master that an active row still uses is 409 `CONFLICT` `reason: IN_USE`
  (company → brands/cinemas; brand, cinema type/tier, area, region, territory → cinemas), D39.
- Reactivating a master whose tenant parent is inactive (e.g. a brand of an inactive company)
  is 409 `CONFLICT` `reason: REF_INACTIVE` with the `field`; reactivate the parent first (D40).
  Both checks take locks, so they hold under concurrent writes (database.md → Querying rules 9).
- Brand: `companyId` (required, an active company of the same tenant; locked while cinemas use
  the brand: 400 `any.locked`, checked before the update; a race that reaches
  `FK_Cinema_Brand` gets the same 400 through the master's `foreignKeys` map), `name`, `code`
  (unique per tenant), `logoPath` (this tenant's `brand` image), primary/secondary/text
  colours (`#RRGGBB`), tag line, website, support email/phone. Filter `?companyId=`.

Build one generic pattern and reuse it, then customise only the masters that need
more (Company, Distributor). It lives in `services/backoffice/src/masters/`:
- `defineMaster(config)`: the config gives the model, the fields (each with a column, a
  Joi schema and flags: `required`, `search`, `sort`, `filter`, `ref`, `readOnly`), the
  default sort, unique constraint → field names, the module (default `Masters`), and
  optional hooks: `beforeWrite(ctx, input, { op, existing })` (throws to refuse),
  `scopeWhere(ctx)` (e.g. cinema scope) and `canCreate(ctx)`. From it come the
  validator schemas, the sort/filter allow-lists, the attribute list, the DTO mapping
  and the OpenAPI (`masters/openapi.js`, merged by `scripts/gen-spec.js`), so the spec
  can't drift from the validator.
- `createMasterService(config)`: `list` (paginated, `q` LIKE search on configured
  columns with wildcards escaped, `isActive` and exact-match filters, allow-listed sort,
  explicit attributes, two queries whatever the page size), `get`, `create`, `update`,
  `setActive`. Tenant masters run in `withTransaction(ctx)` with `withTenant`. Global
  masters are read without a tenant context and written only by platform admins under
  `withSystemContext`. Each `ref` field must point at an existing, active row (own
  tenant for tenant refs) when set or changed, else 400 on that field.
- `createMasterRouter({ service, readGuard, editGuard, extend })`:
  - `GET /` and `GET /:id` (read guard);
  - `POST /`, `PUT /:id` (whole record + `rowVersion`), `POST /:id/activate` and
    `POST /:id/deactivate` (`{ rowVersion }`) (edit guard);
  - `extend` mounts sub-resource routes.

  There is never a hard delete.
- Writes are compare-and-set on `RowVersion` (409 `STALE_WRITE`), audited in the same
  transaction (`MASTER_CREATED/UPDATED/ACTIVATED/DEACTIVATED`). A unique-key clash is
  409 `DUPLICATE` with `details.field`. Another tenant's id is 404.

## Cinema
`/api/admin/cinemas` on the generic master router (`masters/cinemaMasters.js`, module
`Cinemas`):
- Fields: company (required), brand, code (upper-case, unique per tenant), ERP code
  (unique when set), name (unique per tenant), display name, type, tier, area, region,
  territory, state + city (required; the city must belong to the state), address, pincode,
  latitude/longitude, time zone (required, from the TimeZone master), currency,
  business hours (below), GSTIN override, FSSAI number/expiry, phones, email,
  website, remarks, show broken seats to customers (`showBrokenSeatsOnline`, default off, D83).
- Company, brand, type, tier, area, region and territory must be active rows of the same
  tenant (400 on the field); the brand must belong to the chosen company.
- GSTIN override: valid check digit, first two digits = the cinema state's GST code, and
  the PAN part = the operating company's PAN. Empty means the company's main GSTIN in the cinema's state. A new choice
  must be an active GSTIN of the company in that state (400 `ref.invalid`, D144); a value saved earlier stays valid
  while company and state stay the same, also when it was never in the company's list. The admin offers the list
  (`GstinSelect`).
- Business hours (D102): `businessHoursId` picks a shared row; `businessDayStartHour` is read-only and is that row's
  hour, copied to the cinema. Left out on a new cinema: the active row that starts at the company's default hour
  (`BUSINESS_DAY_START_HOUR`), or 400 asking to choose when there is none.
- Cinema scope (D38): list/get/update/activate/deactivate and operating hours apply
  `cinemaScope(ctx)`; a cinema outside the user's scope is 404. Only tenant-wide users
  create cinemas (403 otherwise). F10 (D89): only tenant-wide users change a cinema's
  **company, GSTIN override, state, time zone and business hours** (403 naming the fields;
  resending the same values is fine, and `null` business hours keep the current ones). They decide
  tax and the business day of every show and booking there. The admin shows them read-only to
  cinema-restricted staff (`GET /auth/me` → `tenantWide: false`). Once shows exist, time zone and
  day start are also locked while the cinema has future shows (Week 4, roadmap "Show-dependent
  rules").
- `GET`/`PUT /cinemas/:id/operating-hours` `{ rowVersion, items: [{ dayOfWeek 1–7,
  isClosed, opensAt, closesAt }] }`: one row per day, `HH:MM` cinema-local, `closesAt ≤
  opensAt` = closes after midnight, no times on a closed day. A day not listed has **no recorded
  hours** (it is not closed and does not restrict scheduling); `[]` clears them all (D49). Replaced in one transaction
  that compare-and-sets the cinema's RowVersion.
- **Seat channel rules** (D83): `GET`/`PUT /cinemas/:id/seat-channel-rules` `{ rowVersion,
  items: [{ screenId, seatCategoryId, seatLabel, blockFor ONLINE|POS, note }] }` (max 200).
  Empty screen/category/seat = the whole cinema; a seat label needs a screen and no category.
  The server checks that each screen belongs to this cinema, that newly used screens and
  categories are active, and that a newly added seat label is a seat of that screen in a published layout still in use or
  scheduled (D87; `usage` under Screens below); 400 on the
  item's field. The same scope + side twice is a 400. Replaced in one transaction with the
  cinema's RowVersion compare-and-set; audited `SEAT_CHANNEL_RULES_REPLACED` (before/after).
- **House-seat release rules** (D83): `GET`/`PUT /cinemas/:id/house-release-rules`
  `{ rowVersion, items: [{ screenId, releaseMinutesBeforeShow 1–1440, daysOfWeek [1–7],
  fromDate, toDate, note }] }` (max 50). Dates are cinema-local and inclusive (`toDate ≥
  fromDate`); the screen must belong to the cinema (active when newly used); the same rule twice
  is a 400. Rules add up: a seat is blocked on a side if **any** rule covering it says so; no rule re-opens what a
  wider one blocks. Blocking a scope both ONLINE and POS is allowed (the seats are then sold nowhere).
  Days and dates mean the show's **business date** at the cinema (a 01:00 show belongs to the day before). Audited `HOUSE_RELEASE_RULES_REPLACED`.
  The release itself runs once ShowSeat exists (booking engine); several matching rules → the
  earliest release wins.
- Deactivate only while no active screen uses the cinema (409 `IN_USE`, `usedBy: screen`) and
  no future show (Scheduling → What "future show" means) exists. The show part is **not enforced yet**: it needs `Show`
  (Week 4); TODO in `cinemaMasters.js` and a pending test (`test.todo`) in
  `tests/cinema.routes.test.js`.

## Screens & seat layout
All under `/api/admin/screens` (module Screens, cinema-scoped through the screen's cinema;
out of scope = 404), D42.
- Screen CRUD on the generic master pattern: `cinemaId` (list filter; never changes after
  create), `code` (unique per cinema), `name` (unique per cinema), `screenType`
  (STANDARD/PREMIUM/IMAX/4DX/SCREENX/OTHER), description, width/height (m),
  `cleaningMinutes` 0–120 (default 15). `capacity` is read-only: the seat count of the
  **latest published** layout version, which may start in the future (D87). Supported formats: `GET/PUT /:id/formats { rowVersion, movieFormatIds }`
  (MovieFormat master; saved as a whole list against the screen's rowVersion). A format can't be taken off
  while an open or closed show on the screen that isn't over uses it (409 `IN_USE`, D111).
- **Layout designer API**: `PUT /:id/layouts/draft` creates (`rowVersion: null`) or replaces
  the screen's one draft `ScreenLayout`; `POST /:id/layouts/draft/publish` makes it the
  current version, effective from `effectiveFrom` (cinema business date; default today; not in
  the past, at most two years ahead, not before the current version's start; the previous version
  then ends the day before, or the same day when republished on its start date, and the higher
  version wins on overlapping dates; scope v2); `DELETE /:id/layouts/draft?rowVersion=` discards it (it locks the draft row before deleting its seats, layout before seats as every layout write does: save takes an update lock on the draft, publish X-locks the layout rows with its UPDATEs before it carries blocks to the seats, so none of them can deadlock another; A6.11); `GET /:id/layouts`
  lists versions, each with its `usage` on the cinema's business date today: `IN_USE`, `SCHEDULED` or null (a draft, over, or replaced
  from its own first day). `layoutVersions.js` is the one place that decides it, for this list, seat blocks and seat channel rules (D105); `GET /:id/layouts/:layoutId` returns one version with its seat map in one
  query. Body: grid size + list of seats `{row, number, label, x, y, seatCategoryId, type,
  coupleGroup}` + aisles/gaps implied by empty cells.
  Validation (400 details on `body.seats.<i>.<field>`): 1–1,000 seats; unique labels;
  unique (x,y) inside the grid; unique (row, number); one row label per grid row and one grid
  row per label; every seat has an active category of the tenant; COUPLE seats carry a
  `coupleGroup` and come in exact pairs, adjacent in the same row, in one category;
  `label` is exactly `row + number` (what the ticket shows is where the seat is);
  WHEELCHAIR / COMPANION allowed. This route accepts a 300 KB JSON body (1,000 seats in the
  designer's shape are ~110–130 KB; every other route keeps 100 KB).
- Publishing carries the seat blocks that reach into the new version's time over by seat label ("Layout
  changes and seat blocks" below). Blocks that end before the new version starts stay (D87).
  Seats are inserted with one `INSERT … SELECT FROM OPENJSON(:seats)` (one parameter: no
  2,100-parameter limit, fixed query count). At most one draft and one current version per
  screen (filtered unique indexes); published versions never change.
- **Taking a version back** (D87): `POST /:id/layouts/:layoutId/unschedule { rowVersion }` turns the
  latest published version back into the draft while it hasn't started; the version before it runs on
  without an end date. 409 with `reason`: `NOT_LATEST`, `IN_EFFECT` (already started), `DRAFT_EXISTS`,
  `SEATS_USED` (its seats were blocked at some time, so history points at them: publish a corrected
  version from the same date instead).
- Publishing a new version affects only shows opened after it: a show takes its layout version when
  it opens (Scheduling). See "Layout changes and seat blocks" below.
- **Deactivating a screen** (Week 4, D94) is refused with 409 `IN_USE`, `usedBy: show`, while a future
  show uses it (Scheduling → What "future show" means), as planned for cinemas and movies. It takes the screen lock first, so
  a show can't be created on it at the same moment.
- **Seat blocks**: `POST /:id/seat-blocks { seatIds, reason BROKEN/HOUSE/VIP, fromUtc,
  toUtc|null, note }` blocks 1–1,000 seats of any published layout version in use or scheduled
  (each version has its own seats; 409 `NO_LAYOUT` without one). A block may not run past the last day
  of its version (or the end of the last show on it, if that is later), nor end before its first day, and a scheduled version replaced from its own first
  day can't be blocked: such a block would never apply (D87). Block each version's seats separately;
  an unreleased block **with the same reason** overlapping the range is 409 `OVERLAP` listing the seat
  labels (D96: a house seat can also be blocked as BROKEN; the history says BLOCKED until the last
  one ends). The history says what the seat was and became **at that moment** (D128): a block that starts later is AVAILABLE → AVAILABLE, with its period beside it. Releasing goes on through the couple seats of every layout version;
  `POST /:id/seat-blocks/:blockId/release` ends one; `POST /:id/seat-blocks/release { blockIds }` ends 1–1,000 at once,
  all or none. Both run the same code: 409 `RELEASED` when one was released before, 409 `ENDED` when their time is only
  over, with the `blockIds`; one audit row `SEATS_UNBLOCKED` lists them (D105); times need `Z` or an offset (never a server-local wall
  time), may start at most 24 h back and must end in the future;
  `GET /:id/seat-blocks?active=` lists them. Blocking a seat with existing bookings in that
  range is refused (409 `SEATS_BOOKED` with the seats and shows; the bookings themselves come with the booking
  engine), and creating or releasing a block updates the block state of the affected open shows' (and of shows
  closed before their start: their ticket holders still come)
  `ShowSeat` rows (single UPDATE in `showSeats.js`; booking-engine.md → Block state, D90). Seats held at that
  moment, also by a hold that just ran out (its payment may still be confirmed), are blocked and listed in `heldSeats`.
  Each layout version has its own seats, so shows opened on another version keep selling the same labels: `otherLayouts` names
  the versions and seats, and staff block them there too if it is the same chair (D111).
  **A couple seat is blocked and released with its other half** (D122), also when only one was sent: half a pair can't be sold, so the
  other half would look free and be refused. The answer and the audit row list both. An online or POS rule for one half closes both as well.
- **Online seat rules**: `GET/PUT /:id/online-seat-rules { rowVersion, items }` per screen +
  seat category + **online** sales channel: release N minutes (1–1440) before the show **or**
  cap % online (0–100), exactly one (CHECK).
- `SeatStatusHistory` written for every block/unblock in the same transaction
  (`GET /:id/seats/:seatId/history`, newest first, keyset paged by `cursor`, A49).
- A seat category used by a layout in use, scheduled or in draft or by an online seat rule can't be
  deactivated (409 `IN_USE`); a sales channel used by a rule can't be deactivated or made
  OFFLINE.

## Movies
Multi-tab form as in `Film-Master.png` / `Detail-creations-required-for-Movie-Creation.png`.
Permission module `Movies` for movies, distributors and people (D45).

**Masters (generic pattern, D39/D40)**
- `/api/admin/masters/distributors`: code, name, GSTIN (check digit; with a state, its first two
  digits must be the state's GST code, 400 `gstin.state`), contact, address, state,
  remarks. Can't be deactivated while an active movie's distributor terms use it (409 `IN_USE`).
- `/api/admin/masters/people`: cast & crew; code, name, photo (upload entity `person`), bio.
  Can't be deactivated while credited on an active movie.
- The other way round: a movie can't be reactivated while one of its distributors
  or credited people is inactive (409 `REF_INACTIVE`, `field` = `distributors` or
  `credits`); reactivate the master or remove it from the movie first.
- `/api/admin/movies`: code, title, original title, tag line, synopsis, duration, interval
  (default 15), end-credit minutes, censor rating, release date, `FilmType`
  (REGIONAL/HOLLYWOOD/OTHERS, used by LBET), display order. List: search on code/title/original
  title, filters censor rating/film type/active, sort code/title/duration/release date/display
  order (default newest release first). `trailerUrl` is read-only here (the media tab sets it). `intervalMinutes` and
  `endCreditMinutes` must each be less than `durationMinutes` (400).
- **Who changes films (D124, the client's answer to Q41):** everybody with the right to films (`Movies:create`, `Movies:edit`), staff limited to
  some cinemas too, although a film, its distributors and its people are shared by every cinema of the company. The role `cinema_manager` has the right by
  default. Two exceptions: in `cinema-intervals` they save their own cinemas' rows only, and rebates stay with tenant-wide users (below).
- Deactivating a film with future shows → 409 `IN_USE` (Scheduling → what "future show" means).

**Tabs** — `GET`/`PUT /api/admin/movies/:id/<tab>`, each a whole list saved in one transaction
against the movie's `rowVersion` (stale → 409 `STALE_WRITE`; the response carries the new one).
Refs added by a save must exist and be active (tenant refs read `WITH (HOLDLOCK)`, D40); refs
already on the movie stay even if since deactivated. 400 details point at `body.<field>.<i>`.

| Tab | Body | Rules |
| --- | --- | --- |
| `classification` | `languageIds`, `genreIds`, `movieFormatIds` (1–20 each), `soundFormatIds` (0–20) | order kept (first = primary). What an open or closed show that isn't over uses can't be taken off (409 `IN_USE`, D111) |
| `credits` | `items[]`: personId, creditType (ACTOR/DIRECTOR/PRODUCER/WRITER/MUSIC/CINEMATOGRAPHER/EDITOR/CREW), characterName, sortOrder | characterName only for ACTOR; (person, type) unique; ≤ 200 |
| `distributors` | `items[]`: distributorId, filmTerritoryId, fromDate, toDate (null = open), `shares[]` {weekNo 0–52, shareBp 0–10000}; the highest week given applies to every later week; week 0 alone = flat rate, otherwise weeks run 1, 2, … with no gap (400, D49) | read with `Movies:edit` only (D96); periods of one territory may not overlap; ≤ 50 periods, 1–53 weeks each, week unique |
| `media` | `trailerUrl` (https, YouTube or Vimeo only: the customer app embeds it), `items[]`: mediaType POSTER/BANNER/STILL, filePath, sortOrder | one poster, one banner, ≤ 20 stills; paths must be this tenant's uploads (`movie-poster` for poster/banner, `movie-still`), else 404 |
| `sales-channels` | `items[]`: salesChannelId, isAllowed | GET lists every active channel; no row = allowed |
| `cinema-intervals` | `items[]`: cinemaId, intervalMinutes 0–60 and less than the movie's duration | cinema-restricted staff see and replace only their cinemas' rows (D38) |
| `certificate` | `certificate`: {certificateNumber, issuedOn (date or null, not in the future), filePath, fileName} or `null` to remove it | censor certificate (D84): one per movie; the PDF must be this tenant's `movie-certificate` upload (else 404) that is on disk (else 400) and not another movie's certificate (400); a replaced or removed PDF is deleted after the commit; audited `MOVIE_CERTIFICATE_REPLACED` |
| `rebates` | `items[]`: {stateId, benefitType TAX_FREE/TAX_REBATE, rebateBp (TAX_REBATE only), fromDate, toDate or null, notificationRef, remarks}; `correctPastBookings` (required, no default) | film rebates per state (D76, D86); periods of one state may not overlap; audited `MOVIE_REBATES_REPLACED` |

- **Certificate download**: `GET /api/admin/movies/:id/certificate/download` streams the PDF as an
  attachment (`no-store`, no `ETag`), `Movies:edit` only and audited, like company documents (D37, Q27).
  Without `Movies:edit` the tab's `filePath` is `null`.

- **Rebates → "Correct past bookings?"**: the admin asks on every save. `true` recomputes
  **all** past bookings of the film from the rebates now listed (also ones saved earlier with No): it
  runs the client's rebate procedure inside the save's transaction (saved and corrected together, or neither) and
  returns its count in `correctedBookings`. While the procedure is not connected
  (`correctionAvailable: false`, also for cinema-restricted staff), `true` is 422 `REBATE_NOT_CONFIGURED` and nothing is saved.
  Only tenant-wide staff save rebates (F10, D89; 403 for cinema-restricted staff, the same rule
  and error as tax policies, D87): a rebate applies to every cinema of the state, and so does
  the correction. Restricted staff see the tab read-only. Another tenant's film stays 404.
  The fields are provisional until Q32.
- Distributor agreement PDF (`MovieDistributor.AgreementPath`) is not exposed yet (D45).

### Layout changes and seat blocks (built in Week 4, D92; our proposed default until Q23 is answered)
A hall with open-ended broken or house seats gets a new layout without putting them back on sale
(`screenLayouts.service.js`, `seatBlocks.service.js`, `layoutVersions.js`):

- **A version is in use** while its date range includes today or later, **or while a future show
  that isn't cancelled uses it**. Seats of a version in use can be blocked and released, so a show
  already on sale keeps its layout and its seats can still be blocked. A block may run to the end of
  the version's range or of its last such show's business date, whichever is later.
- **Publishing carries blocks over by seat label.** For every unreleased block **on the layout being
  replaced** (not on older ones: their blocks were carried when they were replaced) that reaches into
  the new version's time, one copy is made on the seat with the same label in the new version, with the
  same reason, end and note. The original stays for shows that use the old version (D97).
  - **It starts at the later of the two dates:** the block's own start or the new version's start. A
    block for 20–25 January carried to a layout that starts on the 10th still starts on the 20th.
  - **`SeatBlock.CarriedFromId` always names the first original**, also when a copy is copied, so all rows
    of one blocked chair share one id. A filtered unique index on (TenantId, CarriedFromId, SeatId)
    stops a second copy.
  - **Copies write no `SeatStatusHistory`.** The block and its release are recorded on the original only. That
    table refuses deletes and has foreign keys to the block and the seat, so a copy with a history row
    could never be removed when the version is taken back. A seat's history is read through the original:
    `GET /:id/seats/:seatId/history` of a new seat includes the rows of the blocks carried to it.
  - `GET /:id/seat-blocks` lists originals and copies; a copy names its original in `carriedFromId`.
- **Never onto another chair unnoticed.** The designer keeps labels (frontend.md, F2), but Renumber, the
  seat number field and row labels can still move one to another chair: a broken A5 would go back on
  sale and its neighbour be blocked. So the **server** compares the blocked seats' grid positions in the
  two versions. When any differs, publish answers 409 `BLOCKED_SEATS_MOVED` listing each label with both
  positions in `details.moved`, and saves nothing; staff check the list and send again with `confirmMovedBlocks` holding
  exactly those labels (an inserted aisle moves them too, and is confirmed the same way). Seats named
  in a `SeatChannelRule` are checked and listed with them. The list in the designer is only a help.
- **Refused only for seats that disappear:** 409 `ACTIVE_BLOCKS` lists the blocked labels the new
  version doesn't have. Staff release those or put the seats back. Refused too when single chairs became a pair and only one of
  them is blocked: 409 `COUPLE_HALF_BLOCKED` lists the other halves (D122).
- Releasing a block releases its unreleased copies and its original with it: staff see one blocked chair,
  and one history row on the original.
- **Taking a version back** is also refused while a show uses it (409, `reason: SHOWS_EXIST`). A show taken off sale, or
  cancelled without ever having a booking, has given up its layout version (D110), so nothing points at the seats when they are edited again. Copies
  made by the publish don't count as `SEATS_USED`; they are deleted with it and the originals carry on.
- All of it runs under the screen lock (Scheduling → One lock per screen).

## Scheduling
Design for Week 4 (D90–D94). Built so far: the tables, the business date and time, the screen lock in the
seat block, layout and screen services, and adding and changing drafts with their prices and channels.
Tables: database.md → Scheduling & pricing.

**Routes built** (`/api/admin/shows`, module Schedules; `shows.service.js`, rules in `showRules.js`):

| Route | What |
| --- | --- |
| `GET /?cinemaId&fromDate&toDate` | one cinema's schedule by business date, at most 31 days after `fromDate`; filters `screenId`, `movieId`, `status` |
| `GET /:id` | the show with `prices` and `salesChannels` (every channel that sells tickets, with `isAvailable` and `isOpen`). Ticket prices are public, so reading them needs no `Pricing:read` |
| `POST /`, `PUT /:id` | one save for the show, its prices and its channels. `prices` is the whole list; left out = unchanged. A `PUT` needs `rowVersion` and a draft (409 `NOT_DRAFT`) |
| `GET /:id/price-history` | every price change, newest first (`Pricing:read`) |
| `POST /:id/open`, `POST /open` | put one draft on sale, or up to 50 with a result for each |
| `POST /:id/take-off-sale`, `/:id/close`, `/:id/cancel` | the other changes of state (One state, below) |
| `POST /copy`, `POST /copy-days` | copy some shows, or whole business dates (Copying, below) |
| `PUT /:id/sales` | prices and channels of a show that is OPEN; `PUT /:id` stays for drafts |

All of the changes of state take the show's `rowVersion`, and every change needs `Schedules:edit` (`showSales.service.js`).

- A clash is 409 `SHOW_OVERLAP` with the shows in the way in `details.shows`. A show can be planned at most two years ahead.
- Left out on a new show: rating, interval and credits come from the film, and every channel the film may be sold on
  is opened (D109). On a change they stay as they are, unless the film changes. A channel that was open may stay open after the
  film loses it, until the film of the show changes; it can't be opened again.
- Changing a draft whose start has passed is allowed while the start itself stays the same.
- A cinema, screen or film with a future show can't be deactivated, and such a cinema keeps its time zone and
  day start (409 `IN_USE`, `usedBy: 'show'`; `services/futureShows.js`).

**Cinema scope on every route.** Show, screen and cinema ids, in the path or the body, go through
`withTenant` + `cinemaScope(ctx, 'CinemaId')` before anything else happens. Outside the caller's
cinemas an id in the path is 404; one in a body list (bulk copy, opening several) is refused exactly
like an id that doesn't exist. Cancelling a show that has bookings cancels them too, so it needs
`Bookings:edit` as well as `Schedules:edit`. It creates no refunds (D107).

- Day view per cinema (all screens × timeline) and week view, as in the schedule mockups.
- **Create show:** screen, film, language (one of the film's), format, sound format, start time (cinema
  local). Censor rating, film length, interval, credits and trailers are copied and stored on the show, so a
  film edited later doesn't move shows already saved; interval, credits and trailers are editable there. The
  interval is the cinema's own when it has one (`cinema-intervals`), else the film's. The
  server computes `StartsAtUtc`, `EndsAtUtc` and copies the screen's `CleaningMinutes`.
- **End time (D97):** `EndsAtUtc = start + trailers + film length + interval`. The end credits are part
  of the film's length (they must be shorter than it, D49), so they are not added again; the show
  stores them for the staff's view of when cleaning can start. Trailers and ads start with the cinema's
  `defaultTrailerMinutes` (0 unless set) when `trailerMinutes` is left out; each show can have its own (D124). Changing the cinema's number changes no show.
- **Business date and time in the API (D97):** a show is sent as `{ businessDate, time }`, both in the cinema's
  zone, never as one date-time. The server decides the calendar day: a time before the cinema's day start
  belongs to the next one, so "00:30" in Friday's view is early Saturday. The answer carries both and `StartsAtUtc`.
  `cinemaClock().toUtc()` does it. Where clocks change, a time that is skipped is refused (400) and one that comes
  twice means the first.
- **Booking window (D97, Q44):** `BookingOpensAtUtc` (empty = as soon as the show is open),
  `BookingClosesMinutes` (customers and partners; minutes from the start, the client's way of counting: -120 = two hours before, 0 = until the
  start, 120 = two hours after, at the latest until the show ends; D126). Booking always opens before the start. The box office may sell until the closing
  job. The client's Add Show form also has a cancellation cutoff: left out, because customers don't cancel in our app
  (D107).
- Format must be supported by both screen and film (3D only when both allow it); the film must be
  active and released by that date, **except for a paid preview**, which is by definition earlier (D97).
- Sales channels per show (open/closed). Only an active channel that sells tickets (`TICKETING` in its
  `AllowedModules`) and that the film is allowed on can be opened; anything else is 400 on that channel.
- **Remarks** (up to 300 characters, as in the client's form) are for staff only.
- Flags for reporting: special show, paid preview.
- **Not in the past (D105):** a show can't be created, moved, copied to or opened at a start time that has passed
  (400 on the time, 409 `SHOW_STARTED` when opening).
- **Defaults (D126):** left out, `bookingClosesMinutes` is the cinema's `defaultBookingClosesMinutes` (-10 unless changed on the cinema's
  page); each show can have its own. The box office sells until the closing
  job runs, 30 minutes after the start or when online booking closes, whichever is later.
- **Permissions (D105):** saving, opening, closing and copying shows need `Schedules`; changing or emptying a price needs
  `Pricing:edit` as well, also in the same form; for the first price of a category `Pricing:create` is enough (D128). After a show's end its prices and channels can't be changed (409 `SHOW_NOT_OPEN`). Copying a show copies its prices without it, since nothing new is decided.

### One state (provisional, Q38)
`Show.Status` is the only state; there is no separate "published" flag.

| From → to | What it does |
| --- | --- |
| → DRAFT | saved, not on sale, no `ShowSeat` rows; may lack prices |
| DRAFT → OPEN | the **one moment** seats are created (below) |
| OPEN → DRAFT | take off sale to change it: only while it never had a booking and has no active hold (below), and at most 24 hours after its end (409 `SHOW_ENDED`, D111); deletes its `ShowSeat` **and `ShowOnlineQuota`** rows and clears `ScreenLayoutId`, `OpenedAtUtc` and `HouseSeatsReleasedAtUtc`, so opening again starts clean (a CHECK holds it, database.md; D97) |
| OPEN → CLOSED | by the closing job 30 minutes after the start, later while online booking is still open (D126), at the latest at the end, or by staff; no new holds |
| DRAFT, OPEN, CLOSED → CANCELLED | also after sales closed or the show started (a projector fails), at most 24 hours after its end (409 `SHOW_ENDED`, D111; a draft at any time); its bookings are cancelled with it, refunds are paid at the box office (D107); order of steps in booking-engine.md (D93) |

**Seats held or sold (D111, D121).** Both ask `Booking` and `SeatHold`, never `ShowSeat`, which forgets a cancelled booking. Taking off sale:
409 `HAS_BOOKINGS` if the show ever had a booking, 409 `SEATS_SOLD` while somebody is buying. Cancelling ends the holds; with confirmed
bookings it is 409 `HAS_BOOKINGS` with their number until the request says `cancelBookings: true`, which needs `Bookings:edit`. A cancelled
show that never had a booking gives up its seats, quotas and layout version (D110); any other keeps them.

While OPEN, prices (for new holds) and channels can change; screen, film, language, format and
time can't. To pause sales, close the channels.

**What "future show" means, everywhere** (deactivating a cinema, screen or film, the lock on time zone
and day start, a layout version in use): **not cancelled and not ended** (`Status <> 'CANCELLED' AND EndsAtUtc >
now`). A CLOSED show that hasn't ended still counts: people hold tickets for it (D97).

**Opening** runs in one transaction: take the screen lock; check that the screen, cinema and film are
still active, and that the film and screen still allow its language, format, sound and date (409 `NOT_ALLOWED_NOW`); pick the layout version for the show's business date (D81) and store it in
`ScreenLayoutId`; require a price **above 0**, and for a 3D show a 3D extra (0 is allowed, empty is not),
for every category in that layout, else 422 listing the ones missing; **check the tax of every price** (below); create the `ShowSeat` rows with seat rules and seat blocks applied, and the online quotas
(booking-engine.md). Several shows can be opened at once, with a result per show; after 15 s no other one is started (`SERVICE_BUSY`).

**Tax is checked before a price can sell (D105).** A price above 0 is not enough: the client's procedure refuses some
prices and some states (Q50, Q51, Q56), and then every sale of the show would fail. So opening a show, and changing a price while it
is OPEN, ask the `TaxProvider` once per different price. Any refusal is 422 and lists each category with its
price and reason (`TAX_RATE_NOT_FOUND`, `PRICE_BELOW_CHARGES`, …); nothing is saved. A draft may keep such a price, and the drawer shows
the reason beside it. The check runs before the screen lock is taken, and the prices are compared again under
the lock (changed meanwhile → 409 `STALE_WRITE`), so nobody waits on the procedure. It is a check only: the tax a customer pays is
worked out at the hold (tax-engine.md).

### One lock per screen (D91)
- **The overlap rule:** two shows on a screen that aren't cancelled may not intersect, comparing real
  UTC times, `[StartsAtUtc, EndsAtUtc + CleaningMinutes)` against each other, **whatever their business
  dates**. With a 06:00 day start, a 04:00–07:00 show and a 06:15 show belong to different business
  dates and still clash.
- **Look first, then lock:** app locks are shared by the whole database and RLS doesn't cover them. So
  first find the screen with a plain scoped read (404 if it isn't the caller's), then take the lock,
  then read again everything the decision depends on. Otherwise one tenant could hold up another's screen.
- **The lock:** `sp_getapplock('screen:{tenantId}:{screenId}')`, exclusive, owned by the transaction,
  5 s timeout then 503 `SERVICE_BUSY` (`services/screenLock.js`). No date in the name: a lock per date is what let those two shows both save.
- **Everything that depends on a screen's shows, seats or blocks takes it first**, before any
  other lock: show create, edit, open, take off sale and cancel; **price and channel edits** (a price could
  otherwise be cleared while the show is being opened, D97); seat block create and release; the
  house-seat job (one show at a time);
  layout publish and take-back; screen deactivation. Without it, a show could open with a seat that
  was being blocked at that moment.
- Work on several screens (bulk copy, moving a show to another screen) takes the locks **in ascending
  screen id order**, so two of them can't deadlock.
- The customer paths (hold, confirm, cancel a booking) never take it.
- **A cinema's time zone or day start against a new show (D105):** the show's UTC times come from both, and a cinema edit takes no
  screen lock. So creating, moving and opening a show read the cinema with `LOCK.HOLD` right after the screen lock, and keep it to the
  end. The cinema edit does its compare-and-set first and then looks for future shows with `LOCK.COMMITTED` (409 `IN_USE`). Whichever
  comes second waits and sees the other; checking first would let both through.

### Prices (D77, D94)
- One price per seat category on the show (`ShowPrice`), plus a **3D extra** (`price3dPaise`). A 3D show sells at
  the price and the extra together, any other show at the price alone, whatever extra is typed (D124, the client's answer to Q40). Tax is worked out on
  the sum. There are no price cards.
- While the show is OPEN that price can be changed but not emptied or set to 0: every purchase would fail
  (a total of 0 is refused at the hold; only a voucher makes a ticket free).
- Every change writes `PriceHistory` in the same transaction: old and new price, who, when, and whether
  it was typed or copied.
- The drawer shows the tax parts from the `TaxProvider` (tax-engine.md); the server never prices
  through the frozen in-house engine (D75, D105).

### Copying
- **Copy-paste a show, copy previous/next day** (all shows of a screen or cinema from date A to date(s)
  B), **bulk copy** (date range × selected screens). One transaction per target day, the overlap rule is
  checked again, and the result lists every show as created or skipped with the reason.
- **Built** (`copyShows.service.js`): `POST /shows/copy { showIds, dates, screenIds?, time? }` copies shows of one cinema to
  dates × optional screens, one show also to another time. `POST /shows/copy-days { cinemaId, fromDate, dates, screenIds? }` copies
  a business date of a cinema or some of its screens, without cancelled shows. At most 200 copies and 31 dates. Wrong ids
  or limits are 400 and nothing is made; after that every copy is listed with its new id, or with the error that adding it by
  hand would give. After 15 s no other date is started (`SERVICE_BUSY`: send those again). Sending the same copy twice makes
  nothing twice, because the slots are taken.
- A copy keeps the interval, credits, trailers, rating, flags, remarks and booking window (online sales open as long before the
  start as before); film length and cleaning time are today's. A channel is open where the source has it open and the
  film may still be sold on it. Prices of inactive seat categories are left out.
- Copies are always DRAFT. Prices are copied by seat category; a category the target screen has and the
  source doesn't is left blank, so the show can't open until it is priced.
- **Against the client's mockups (D105, until Q38):** their form also has a status for the copies, "Overwrite" or "Create new" for
  a slot that is taken, and "Copy pricing from". We propose: copies stay drafts, then one button opens all that are priced; a taken slot is
  skipped and reported, and Overwrite, if they need it, replaces drafts only, never a show that was on sale; "Copy pricing from"
  fills a show's prices from another show of the same cinema.
- **Limits (D105):** a request must finish within 30 s. One bulk copy makes at most 200 shows and one "open several" at most 50; more is 400,
  and the admin sends the next part itself. Every show opened is its own transaction, so one refusal doesn't undo the others.
- Show closing job: shows past start + 30 minutes and past the end of online booking, or over → CLOSED (D126). Show tax at closure comes after Phase 1.

## Bookings and refunds
Built: `services/bookings.service.js`; the two decisions about a refund are in `packages/booking-core/src/staffRefunds.js` (D141).
- `GET /api/admin/bookings` (`Bookings:read`): by `mobile`, `bookingCode` or `showId`, one of them at least (400 without), and `status`. Newest first. A mobile number is ten digits, as it is stored.
- `GET /api/admin/bookings/:id` (the booking's public id): seats with the price breakup, and every payment of its hold with its refund, money that came twice included.
- `GET /api/admin/refunds?status=` (`Refunds:read`; without a status the ones that need attention: FAILED, or PENDING or SENT after five failed tries or more) and `GET /api/admin/payments/needing-attention` (`Refunds:read`): payments that failed five times or more and are still tried.
- `POST /api/admin/refunds/:id/retry` `{ attempt }` and `/:id/settle-outside` `{ attempt, reference }` (`Refunds:edit`, `Idempotency-Key` required, audited as `REFUND_RETRIED` and `REFUND_SETTLED_OUTSIDE`).
  Only from FAILED and only for the attempt the caller saw, else 409 with reason `REFUND_CHANGED`. An account of the other environment can't be tried again here (409, `OTHER_ENVIRONMENT`; `canRetry` false in the list), but can be settled outside.
- Staff of some cinemas see only what belongs to a show there. A booking or refund elsewhere is 404, in a list it is left out.
- Mobile and email are whole for those with `edit` of the module (Bookings, or Refunds for the two lists about money) and shortened for those who only read, as in the masters (N9).
- `LastError` is not in any answer: it is for the log.
- `totalPaise` is the price of the seats, `discountPaise` what a voucher took off; the customer paid the difference. The details name the code (D142).
- Cancelling a booking from this screen isn't built.

## Payment accounts
`/api/admin/payment-accounts` (module Settings; D135): the Cashfree account of each company, or one for every company without its own (`companyId: null`, always said explicitly).
- List (filters `companyId`, `isActive`), read, create `{ companyId, appId, secretKey }`, `/:id/change-key`, `/:id/activate`, `/:id/deactivate`.
- The secret key goes in and never comes out: no answer, audit row or log has it. The environment is the installation's, not a field.
- One account in use per company: the unique index decides, also when two people save at once (409 `ACCOUNT_EXISTS`).
- An App ID is stored once per company of ours and environment (409 `DUPLICATE`): a second row would keep an old key for the first one's refunds. A secret key typed as App ID is refused.
- An account of the other environment is shown as not used (`isInUse` false) and can't be activated (409 `OTHER_ENVIRONMENT`); its key can still be changed, for its old payments.
- Deactivating a company's own account stops its online sales; it doesn't move to the account for all (payments.md → Credentials).
- App ID and company never change: payments, refunds and messages belong to the account that took them. Another account = deactivate this one, add a new one.
- After a change of key the one used until then is still accepted for messages. The same key again is refused: it would push the earlier one out. After a mistyped key the one before the mistake is gone too (then the check every 30 s finds the payment instead of the message); a leaked key is out after two changes.
- Writes for head office only (staff of some cinemas read), with the `rowVersion`, audited.
- We don't ask Cashfree whether the keys work; a wrong key shows at the first payment.

## Vouchers
Built: `services/vouchers.service.js` (D142). What a code does at the sale: booking-engine.md → Vouchers.
- `/api/admin/vouchers` (module Vouchers): list (`q` = part of the name or a whole code, `isActive`), read, create, change, `/:id/activate`, `/:id/deactivate`.
  Head office only for every write; staff of some cinemas read. With the `rowVersion`, audited.
- The discount is a fixed amount (`FLAT`, `valuePaise`) or a percentage (`PERCENT`, `percentBps`, with an optional `maxDiscountPaise`). Optional: a lowest total
  (`minOrderPaise`), `perCustomerLimit`, and lists of cinemas, films and seat categories (an empty list = all of them).
- Codes: `SHARED` = one code for everybody, typed by head office, for `usesPerCode` bookings in total (empty = no limit; a code that takes off 100% needs a number). `GENERATED` = up to 5000 codes for one
  booking each, made by the server; `POST /:id/codes` adds more. The kind and the code never change. A code is unique per company, in capitals.
- Generated codes are only in the CSV of `GET /:id/codes/download` (`Vouchers:edit`, head office, audited each time, never kept by a browser): each code and whether it is used.
- `GET /:id/usage`: the bookings made with it and the discounts' sum, without contact details; staff of some cinemas see those of their cinemas.
- `usedCount` counts the whole company, also for staff of some cinemas: a number only, no amounts or bookings.
- `PUT` needs every rule, empty ones as null or []: one left out would be taken off the voucher unnoticed.
- A change counts for codes applied after it: a hold keeps the discount it was given. Switching a voucher off doesn't take it from a hold either.
- Vouchers are never deleted: holds and bookings point at them.

## Booking emails
Built (D143): `packages/booking-core/src/messages`, the jobs `queueEmails` and `sendEmails` of the booking service, and the screen Settings → Booking emails. Staff get no emails (D95).
- **Three kinds:** `BOOKING_CONFIRMED` (seats, price, booking code and QR code), `BOOKING_CANCELLED` (the show was cancelled; the money is given back at the box office, D107), `PAYMENT_RETURNED` (money came in and no ticket could be given, or it came twice).
- **Who gets one:** customers of our own website who gave an address. BookMyShow, District and the box office tell their buyers themselves.
- **Never in the way of a sale:** a new booking, a cancelled one and a new refund only carry a mark, `EmailDueAtUtc`, which is a column default. A job turns it into a row of `EmailOutbox` within 15 seconds. Rows from before the migration have no mark, so old bookings get no email.
- **Nothing about a show that is over.** Such an email isn't queued, and a queued one becomes `SKIPPED`, also while there is no mail server. So nothing old goes out on the day one is set up. The same rule means that money which comes in after the show and goes back is not announced by email; staff see it on the bookings screen. Nor is a cancellation, when a show is cancelled after its end: staff tell those customers.
- **Asked again right before sending:** the show, the switch, and whether a confirmed booking has been cancelled since. The text is made from the booking at that moment; the queue holds only the address and which booking it is.
- **Templates are code**, the same for every company, with every value escaped. The company's name is the sender's name, its logo (`Company.LogoPath` of the cinema's company) stands at the top as a PNG inside the email, and answers go to the tenant's support email. Without a logo, or when the file can't be read, the name stands there.
- **Sending:** plain SMTP (nodemailer), no provider of ours. Each row is taken with a compare-and-set for 5 minutes, and no transaction is open while the mail server is asked. An address the server says doesn't exist (5.1.x, or 5.2.1 switched off) is `FAILED`, and so is an email whose size or content it refuses five times; anything else is tried again until the show is over. A mail server that is away, or that refuses us (login, sender, 5.7.x such as relaying), ends the run; it is left alone for 1, 2, 4 … 30 minutes, then one email tries it first. One email may take 2 minutes at most. If the service stops between sending and noting it, or the database is away for longer than a few tries, the email goes out twice, with the same Message-ID.
- **Fair between companies:** at most 4 of the 10 at once belong to one company, so a cancelled day of shows doesn't hold up the others' tickets.
- **A returned payment** is announced only when we send the money: not when the gateway had given all of it back itself, nor when staff settled the refund another way. While the refund has failed, the email waits.
- **With a voucher** the emails show the ticket price, the voucher's discount and what was paid (`TotalPaise` less `DiscountPaise`, D142). When a voucher covered everything, the cancellation says nothing about money back, because none was paid.
- **Test servers:** `SMTP_REDIRECT_TO` takes every email there (architecture.md), so a copy of the real database can't write to customers.
- `GET /api/admin/messages` (`Settings:read`): the kinds and whether they are on. Without a row in `TenantSetting` (`EMAIL_<kind>`) a kind is on.
- `PUT /api/admin/messages/:kind` `{ enabled }` (`Settings:edit`, head office only, audited). What was sold while a kind was off gets no email later.
- `GET /api/admin/messages/:kind/preview?companyId=` (`Settings:read`): subject and HTML with made-up values and the name and logo of that company, or of the first one. Nothing is sent. The screen shows it in a frame without scripts.
- Tests can't reach a mail server: with `NODE_ENV=test` the real transport refuses to open.
- WhatsApp and SMS follow when a provider account and approved templates exist (D129).

## Uploads
See tenancy-and-security.md → Uploads.

## Audit
Every write here calls `audit(...)`. Admin UI has an audit view per entity
(read from `AuditLog`, tenant-scoped).
