# Client reference material

Shared by the client during scoping (Nov–Dec 2026). **Reference only — not final
designs.** Use for field lists and flows; follow this repo's docs and conventions
where they differ.

| Folder | Contents |
| --- | --- |
| `mockups/` | UI mockups: opening masters (country, state, city, company, brand), screen category & layout, film master, schedule manager (day view, add show, copy-paste, bulk copy), tax policy dashboards (MH, KL, TN, rest of India), F&B product master, recipe, GRN |
| `specs/` | Architecture blueprint (the client's broader ERP vision — most of it is **out of our scope**), Taxation spec, F&B Product Master, Recipe and F&B Master Concept. Each PDF has a `.txt` extraction for searching |
| `db-draft/` | The client's draft DB design v7_1 (`.xlsx` + `.txt` dump). Use as a field checklist only |

Known issues in the material:
- Mockup tax numbers don't reconcile; don't use them as test expectations (see docs/tax-engine.md).
- The draft DB's tax tables (`FIN_TaxStructure` Tax1–Tax10) differ from the Taxation spec; we follow the spec.
- Mockups contain screens outside our scope (finance, HR, etc. in the blueprint). Check docs/scope.md.
