---
name: new-endpoint
description: Scaffold a new API endpoint in a service following this repo's conventions - route, Joi validator, service with tenant scoping, OpenAPI annotation, tests (incl. cross-tenant and query-count). Argument is "<service> <module> <what>", e.g. "backoffice cinemas list".
disable-model-invocation: true
argument-hint: <service> <module> <description>
---

Build the endpoint described by `$ARGUMENTS` in this order:

1. Read the doc for the area (see the docs index in CLAUDE.md) and docs/api-conventions.md.
2. **Route** in `services/<service>/src/routes/<module>.routes.js`:
   `authenticate` → `authorize(MODULES.X, ACTIONS.y)` → `validate(schema)` → (idempotency if it
   changes booking/payment/stock state) → controller. Confirm the module exists in
   `@cbp/common/constants` first.
3. **Validator** in `services/<service>/src/validators/<module>.validators.js`: params, query, body;
   every string max length, numbers bounded, arrays maxItems, `stripUnknown`.
4. **OpenAPI annotation** above the route, stating exactly the same constraints as the validator.
5. **Service** in `services/<service>/src/services/<module>.service.js`: takes `ctx` first; uses
   `withTenant(ctx, …)` (and `cinemaScope` if cinema data); explicit `attributes`; no queries in
   loops; writes inside `withTransaction(ctx)` and call `audit(...)` for master/price/tax/refund changes.
   Other tenant's resource → `NotFoundError`.
6. **Controller**: thin — map req → service call → response.
7. **Tests** in `services/<service>/tests/<module>.routes.test.js` (supertest): happy path,
   validation 400, permission 403, **tenant B gets 404**, and for lists a **query-count** assertion
   that doesn't grow with page size.
8. Run `npm test -w services/<service>` and `npm run lint`.
9. Regenerate once at the end: `npm run gen:spec && npm run gen:api`.
