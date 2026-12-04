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

## Getting started (once the code is scaffolded)
```bash
npm install
cp services/booking/.env.example services/booking/.env   # repeat per service
npm run keys:generate      # dev RS256 key pair into ./.keys (gitignored)
npm run db:migrate
npm run db:seed
npm run dev:backoffice     # and the other services / apps you need
```

See [docs/architecture.md](docs/architecture.md) for ports, env vars and jobs.
