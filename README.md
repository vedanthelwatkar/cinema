# Cinema Booking Platform

Multi-tenant cinema ticket booking platform: customer booking web app, admin
dashboard, and five backend services (booking, back office, inventory,
reporting, partner) on one Microsoft SQL Server database.

- Scope: [docs/scope.md](docs/scope.md)
- Plan: [docs/roadmap.md](docs/roadmap.md)
- Client reference material (mockups, specs, draft DB): [docs/reference](docs/reference)

## Prerequisites
- Node.js 22 LTS
- SQL Server 2019+ (Developer edition is fine locally)

## Getting started
Step by step, with a checklist of what is built: [docs/local-setup.md](docs/local-setup.md).

```bash
npm install
npm run dev:setup          # every .env (passwords from .env.integration), token keys, upload folders
npm run db:migrate
npm run db:seed
npm run db:test-tax-rates  # made-up tax rates, development only, when the client's are not loaded
npm run dev:company        # a demo company and its sign-ins, development only
npm run dev                # all five API services; Ctrl-C stops them all
npm run dev:web            # customer app  :5173 (separate terminal)
npm run dev:admin          # admin app     :5174 (separate terminal)
```

Before pushing, run every CI gate locally with `npm run pipe` (summary at the end). To skip some,
set `SKIP` first: `$env:SKIP='secrets,sast'` in PowerShell. Without gitleaks and semgrep installed, those two
gates show "CI only" and run on the pull request.
Development and the client's server are both Windows (D98). You need Node 22 or later, Git for Windows (its
Git Bash runs the `.sh` scripts and hooks) and SQL Server; Docker and WSL aren't used. Database setup:
[docs/database.md](docs/database.md) → SQL Server on Windows.
For the integration gate to use a fresh throwaway database (as CI does), set `DB_ADMIN_USER` and
`DB_ADMIN_PASSWORD` in `.env.integration` (see `.env.integration.example`). The integration suite
runs only on a database whose name has `test`, `pipe` or `scratch` as a `_`-separated part, and the throwaway database
script only creates or drops `*_pipe` / `*_scratch` databases on this machine.

The database must exist before `packages/db/scripts/create-logins.sql` runs, because the script
doesn't create it. Run the **first** `db:migrate` with the services stopped and no other
connections to the database (close SSMS query windows, sqlcmd, report tools): it switches on
READ_COMMITTED_SNAPSHOT, and otherwise it stops after 5 s and asks you to close them.

After every `db:migrate` run `packages/db/scripts/limit-logins.sql` (sysadmin): it takes from the services' logins what they must never write.
In production the services don't start without it. Details: [docs/database.md](docs/database.md).

See [docs/architecture.md](docs/architecture.md) for ports, env vars and jobs.

## Tests
```bash
npm test                   # unit tests, every workspace (no database)
npm run test:integration   # real SQL Server; reads .env.integration (see .env.integration.example)
$env:TEST_LOG=1; $env:LOG_LEVEL='debug'; npm run test:integration   # PowerShell: also print service logs (the error behind a 500)
```
Integration tests need a SQL Server 2019+ database with the three logins from
`packages/db/scripts/create-logins.sql`; the run applies migrations first (as the migrator login).
