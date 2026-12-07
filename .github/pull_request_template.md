## What
<!-- One or two lines: what this PR delivers (roadmap week / items). -->

## Checklist
- [ ] Rebased on the latest `master` (no merge commits)
- [ ] Every route: authenticate → authorize → validate; tenant from the principal only
- [ ] Tenant-B-gets-404, permission-403 and validation-400 tests for new endpoints
- [ ] Lists paginated with query-count tests; no queries in loops
- [ ] Money in integer paise, times in UTC
- [ ] Migrations guarded, named, `down()` refuses to drop data
- [ ] `npm run gen:spec && npm run gen:api` run and committed (no hand edits)
- [ ] Docs and `docs/decisions.md` updated; roadmap ticked
- [ ] Integration suite passes locally against SQL Server

## Notes for review
<!-- Risks, follow-ups, anything waiting on the client. -->
