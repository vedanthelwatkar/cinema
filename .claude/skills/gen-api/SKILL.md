---
name: gen-api
description: Regenerate OpenAPI specs for all services and the Orval clients for both frontends, then typecheck the frontends.
---

1. `npm run gen:spec` — writes `openapi/<service>.json` for each service.
2. `npm run gen:api` — Orval regenerates `apps/web/src/api/generated` and `apps/admin/src/api/generated`.
3. `npm run typecheck -w apps/web && npm run typecheck -w apps/admin`.
4. Report which spec files changed (`git status --short openapi apps/*/src/api/generated`) and any type errors.

Never hand-edit generated files.
