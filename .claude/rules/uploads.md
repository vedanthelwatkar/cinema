---
paths:
  - packages/common/src/upload/**
  - services/backoffice/src/**/upload*
  - services/inventory/src/**/upload*
---

# Upload rules (full detail: docs/tenancy-and-security.md → Uploads)

- Entity must be in the allow-list; it decides folder + permission.
- multer memory storage; validate before anything touches disk.
- Detect type by magic number (JPEG/PNG/WebP; PDF for documents only). Ignore extension/MIME. No SVG.
- Re-encode images with sharp to WebP variants (thumb/md/lg); strip metadata.
- Path `{UPLOAD_ROOT}/{tenantId}/{entity}/{random32hex}-{variant}.webp`, write with flag `wx`.
- Parse stored paths with a strict regex before any filesystem call.
- Company documents are served only via an authenticated, tenant-checked endpoint.
- Delete files after the DB commit; a failed delete only logs.
