# Start the apps and look around

For the Windows development machine that is already set up (SQL Server with the `cbp` database, `.env` files, `npm install`).
A new machine: [docs/local-setup.md](../docs/local-setup.md) → "Setting up a new machine", then come back here.

Run every command in the project folder (`Desktop\cinema`), in **PowerShell** (the prompt starts with `PS C:\...`). Not in an Ubuntu/WSL
terminal: the packages are installed for Windows and don't start there.

## 1. Once: create your sign-ins

```bash
npm run dev:company
```

It asks for one password: at least 10 characters, not a common one. Nothing shows while you type. It creates:

| Sign in as | To see |
| --- | --- |
| `admin@example.com` | the cinema company "Demo Cinemas": almost everything |
| `platform@example.com` | the lists all companies share (countries, cities, currencies) |

If it says "exists already: nothing to do", the sign-ins are there. Go on.

## 2. Every time: start

Terminal 1, the back end (all five services):

```bash
npm run dev
```

Terminal 2, the admin app:

```bash
npm run dev:admin
```

Open <http://localhost:5174> and sign in as `admin@example.com`.

To stop: Ctrl-C in both terminals. The background timers are part of the services, so there is nothing else to start.

## 3. What to open

| Address | What it is |
| --- | --- |
| <http://localhost:5174> | admin app: **the one to look at** |
| <http://localhost:4002/api/admin/docs> | API pages of the back office |
| <http://localhost:4001/api/booking/docs> | API pages of booking: shows, holds, payments, tickets |
| <http://localhost:5173> | customer app: still an empty page (`npm run dev:web`) |

## 4. A first tour (in this order: each step needs the one before)

The database starts empty, so you add a little of everything:

1. **Master Data → Masters → Companies:** a company. Type PIN code `400001` and the state and city fill in.
2. **Seat categories:** for example Silver and Gold.
3. **Cinemas:** a cinema of that company.
4. **Screens & layouts:** a screen. Draw seats, paint them with a category, save the draft, publish it. Then add a format on the
   Formats tab.
5. **Movies:** a film, with a language and the same format as the screen.
6. **Schedules:** choose the cinema, add a show with a price for every category, save the draft, then **Open for sale**.

If "Open for sale" says that a price can't be taxed, the tax rates are missing: `npm run db:test-tax-rates` (made-up rates, for
development only).

The full checklist, screen by screen: [docs/local-setup.md](../docs/local-setup.md), parts 2 to 9.

## 5. What you can't click yet

- **Buying a ticket:** the back end does it (seat map, hold, payment, ticket), but the customer app has no screens yet.
- In the admin menu, Dashboard, Pricing, Vouchers, Bookings, Inventory, Purchasing, Partners, Settings and Tenants say "This screen
  arrives in a later milestone".

## 6. If something goes wrong

| You see | Do |
| --- | --- |
| `EADDRINUSE` or "port … in use" | it already runs in another terminal: stop that one |
| "Cannot find native binding" and paths with `/mnt/c/` | that terminal is Ubuntu/WSL: open a PowerShell one. Don't delete `node_modules` or run `npm i` there |
| "Password is too common" or "at least 10 characters" in step 1 | three unrelated words with dashes and a number |
| signing in fails with a general error | `npm run dev` isn't running: look at terminal 1 |
| "Email or password is incorrect" on the first try | step 1 hasn't been done |
| a database connection error | start the SQL Server service |
| "Too many attempts" | wait as long as it says |
| a message about missing tables or columns after pulling new code | `npm run db:migrate`, then run `packages/db/scripts/limit-logins.sql` in SSMS on `cbp` again |
| a warning about `-T11042` | ignore it |
