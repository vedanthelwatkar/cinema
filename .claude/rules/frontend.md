---
paths:
  - apps/**
---

# Frontend rules (full detail: docs/frontend.md)

- No business rules in the frontend; the server decides prices, availability, permissions.
- Use generated Orval clients from `src/api/generated/`; never hand-edit them.
- Money arrives in paise → `formatMoney`; times arrive UTC → `formatDateTime` in the cinema's zone.
- Tokens: access token in memory, refresh token httpOnly cookie. Nothing in localStorage.
- Service worker caches static assets only — never API responses.
- One Idempotency-Key per user action, persisted per hold in sessionStorage and reused on retry.
- Switch on `error.code`, never on `error.message`.
