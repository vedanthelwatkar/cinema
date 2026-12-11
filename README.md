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
```bash
npm install
cp services/booking/.env.example services/booking/.env   # repeat per service; loaded by the dev scripts
npm run keys:generate      # dev RS256 key pairs (staff, customer) into ./.keys (gitignored)
npm run db:migrate
npm run db:seed
make dev                   # all five API services; Ctrl-C stops them all
make web                   # customer app  :5173 (separate terminal)
make admin                 # admin app     :5174 (separate terminal)
```

Before pushing, run every CI gate locally with `make pipe` (summary at the end). `make test`,
`make itest` and `make lint` run single steps; `make help` lists them all.
For the integration gate to use a fresh throwaway database (as CI does), set `DB_ADMIN_USER` and
`DB_ADMIN_PASSWORD` in `.env.integration` (see `.env.integration.example`). The integration suite
runs only on a database whose name has `test`, `pipe` or `scratch` as a `_`-separated part, and the throwaway database
script only creates or drops `*_pipe` / `*_scratch` databases on this machine.

The database must exist before `packages/db/scripts/create-logins.sql` runs, because the script
doesn't create it. Run the **first** `db:migrate` with the services stopped and no other
connections to the database (close SSMS query windows, sqlcmd, report tools): it switches on
READ_COMMITTED_SNAPSHOT, and otherwise it stops after 5 s and asks you to close them.

See [docs/architecture.md](docs/architecture.md) for ports, env vars and jobs.

## Tests
```bash
npm test                   # unit tests, every workspace (no database)
npm run test:integration   # real SQL Server; reads .env.integration (see .env.integration.example)
TEST_LOG=1 LOG_LEVEL=debug npm run test:integration   # also print service logs (the error behind a 500)
```
Integration tests need a SQL Server 2019+ database with the three logins from
`packages/db/scripts/create-logins.sql`; the run applies migrations first (as the migrator login).
