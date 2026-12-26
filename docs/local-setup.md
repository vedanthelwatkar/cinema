# Running it on your machine, and what to check

How to start the platform on a Windows development machine, and a checklist of everything that is
built so far. There is one database, `cbp` (D106).

## 1. Start it

On a machine that is already set up:

```bash
npm run dev          # the five API services; Ctrl-C stops them all
npm run dev:admin    # in a second terminal
```

Open <http://localhost:5174>.

**First time only**, before signing in, with any terminal:

```bash
npm run dev:company
```

It asks for one password (at least 10 characters, not a common one) and creates two sign-ins:

| Sign-in | For |
| --- | --- |
| `admin@example.com` | the company "Demo Cinemas": everything in parts 2 to 7 |
| `platform@example.com` | the lists every company shares: part 8 |

If something doesn't start:

| You see | Do |
| --- | --- |
| "port … in use" or `EADDRINUSE` | the services are already running in another terminal |
| signing in fails with a general error, not "Email or password is incorrect" | `npm run dev` isn't running, or it stopped: look at its terminal |
| a database connection error | start the SQL Server service |
| "Too many attempts" | wait as long as it says, then use the right password |
| a warning about `-T11042` | nothing to do now: an optional SQL Server setting (docs/database.md) |

### Setting up a new machine

1. SQL Server, the `cbp` database and its logins: [database.md](database.md) → SQL Server on Windows, steps 1–5.
2. `npm install`
3. Copy `.env.integration.example` to `.env.integration` and fill in the passwords you chose for the logins.
4. `npm run dev:setup`: writes every `.env`, the token keys and the upload folders. It never overwrites a file.
5. `npm run db:migrate`, then `npm run db:seed`.
6. Addresses and tax rates. With the client's database restored on the same server: run
   `packages/db/scripts/load-client-masters.sql` and `load-client-tax-rates.sql`. Without it:
   `npm run db:test-tax-rates` (made-up rates, and no PIN code lookup).
7. `npm run dev:company`, then start it as above.

## 2. Sign-in and passwords

- [ ] A wrong password is refused, and the message doesn't say whether the email exists.
- [ ] Sign in as `admin@example.com`. The menu shows no "Platform" group.
- [ ] Refresh the page: you stay signed in. Sign out (in the menu under your name, top right): you are back at the sign-in page.
- [ ] Change your password in the same menu, sign out, and sign in with the new one.

## 3. Company and lists (Master Data → Masters)

- [ ] **Companies** → New company. Type a PIN code such as `400001`: state and city fill in by themselves.
      A few PIN codes have no confirmed city in the client's data (`110001`, `560001`, `600001`): pick the
      city by hand.
- [ ] A wrong PAN or GSTIN is refused with a clear message.
- [ ] After saving, the company has the tabs Company, GST, Contacts and Documents. Add a GST number, a
      contact and a PDF document, then download the document.
- [ ] **Brands**: add one with a logo; the picture shows after saving.
- [ ] **Cinema types** and **Sales channels** are already filled with the client's own rows.
- [ ] **Seat categories**: add two (for example Silver and Gold), with an icon.
- [ ] Add an **Area** and a **Territory**.
- [ ] Open the same record in two browser tabs, save in one, then in the other: the second is told that the
      record has changed, and nothing is overwritten silently.

## 4. Cinemas and screens

- [ ] **Cinemas** → New cinema, for the company you made. Afterwards look at the tabs Operating hours, Screens,
      Seat channel rules and House seat release.
- [ ] **Screens & layouts** → New screen. In the seat layout, add seats, paint categories, add an aisle and a
      gap row, and mark a wheelchair or couple seat.
- [ ] Save the draft, then publish it. A published layout can't be changed: the next change makes a new draft,
      and the published one stays in the list of versions.
- [ ] **Formats** and **Seat blocks** tabs: block a few seats for some dates, then release them.

## 5. Movies

- [ ] **Distributors** and **Cast & crew**: add one of each, a person with a photo.
- [ ] **Movies** → New movie. After saving, go through its tabs: Languages & formats, Cast & crew, Censor
      certificate (PDF), Distributors & share, Media (poster), Sales channels, Cinema intervals, Rebates.

## 6. Tax

- [ ] **Tax policies**, **Show tax** and **Tax simulator** open and work. They are kept as they were and get no
      new features: ticket tax comes from the client's own calculation in the database (D75, D105).
- [ ] The client's calculation, in an SSMS query window on `cbp`:
      `EXEC dbo.Calculate_Movie_Tax '27', 'MR', 236;` gives a base of 200.00, CGST 18.00 and SGST 18.00.

## 7. Shows

Needs a screen with a published layout and its formats, and an active film with a language and one of those formats.

- [ ] **Schedules** → choose the cinema → Add show: film, screen, date, time and a price for every seat category. Save draft.
- [ ] A second show at the same time on that screen is refused, naming the first one.
- [ ] Open the draft → **Open for sale**. It fails with the category's name while a price is missing or can't be taxed
      (development tax rates: `npm run db:test-tax-rates`).
- [ ] On sale, only prices and channels can be changed. Take off sale makes it a draft again; Close sales and Cancel
      show ask first.
- [ ] **Copy this day** to a few dates, then **Select shows** → Select all drafts → open them together.
- [ ] Block a seat on the screen's **Seat blocks** tab for a time with an open show.
- [ ] Nothing else to start: the back office closes shows 30 minutes after their start and releases house seats by itself
      (`job done` in its log).

## 8. Users and roles

- [ ] **Roles** → New role with read access to Movies only.
- [ ] **Users** → New user with that role, and a password you choose. Sign in as that user in a private window:
      only what the role allows is in the menu.
- [ ] Set that user to inactive: in the private window, the next click signs them out.
- [ ] Create a user limited to one cinema: other cinemas don't show up for them.

## 9. Shared lists (as `platform@example.com`)

- [ ] The menu shows only "Platform". **Shared lists** holds the client's countries, states, cities, currencies,
      time zones, cinema grades, territories, payment modes and business hours.
- [ ] Search for a city and open it.

## 10. API docs

With `npm run dev` running:
[back office](http://localhost:4002/api/admin/docs),
[booking](http://localhost:4001/api/booking/docs),
[inventory](http://localhost:4003/api/inventory/docs),
[reports](http://localhost:4004/api/reports/docs),
[partner](http://localhost:4005/api/partner/docs).
The back office has real endpoints; booking has shows, seat maps and holds, without a screen yet.

The booking service finds the company by the web address: `npm run dev:company` gives the demo company `localhost`.
A `services/booking/.env` made before 2026-12-24 needs one more line to hold seats: `TAX_PROCEDURE=dbo.Calculate_Movie_Tax`.

## Not built yet

The admin menu shows only screens that exist (D140). Dashboard, vouchers, bookings, inventory, purchasing, partners and tenants
have none yet, and prices are set on each show. The customer booking app (<http://localhost:5173>) is an empty shell.
Payment, the partner API, inventory and reports follow the [roadmap](roadmap.md).
