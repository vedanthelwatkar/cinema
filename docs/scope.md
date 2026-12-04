# Scope

Source: the scope document shared with the client (Dec 2026). Timeline: **8 weeks**.

## Overview

A BookMyShow-style ticket booking platform that one installation serves to
multiple cinema companies (tenants). Five backend services share one new
Microsoft SQL Server database. We also build a customer booking web app and an
admin dashboard covering back office and inventory. The client builds the POS
and the reporting frontend on top of our APIs, tests the system, and deploys it
on its own on-premise server.

## Who does what

| We deliver | Client provides / handles |
| --- | --- |
| 5 backend services (Node.js, Sequelize) | POS application and reporting frontend |
| Database design, migrations, seed data | Functional / UAT testing and bug reports |
| Customer booking web app | On-premise server, OS, SQL Server licence, deployment |
| Admin dashboard (back office + inventory) | Payment gateway account and credentials |
| API docs (OpenAPI/Swagger) | BookMyShow / District partner docs and sandbox access |
| Source code and setup instructions | SMTP account, domains, SSL certificates |
| | Content (logos, images) |

## In scope — backend

### Booking engine (`services/booking`)
- Show listing, seat-map availability, seat selection
- Seat hold with auto-release on expiry; manual release
- No double booking, enforced in the database
- One payment gateway (client's choice): order creation, verification,
  webhooks, refunds via gateway API
- Idempotency keys on booking, payment and refund calls
- Confirmation, cancellation per configured rules, ticket with booking ID / QR
- Price and tax breakup computed server-side and snapshotted per booking

### Back office (`services/backoffice`)
- Tenant onboarding and settings (name, logo, colours for the customer app)
- Users, roles and permissions per tenant
- Masters: country, state, city, area, region, territory, film territory,
  company (incl. state-wise GST), brand, currency, time zone, cinema type,
  cinema tier, sales channel, payment mode
- Cinema and cinema complex setup, incl. business-day start time
- Screens, seat categories, visual seat layout, online seat restriction rules,
  broken-seat blocking, seat status history
- Movie master: details, languages, formats, sound formats, genres, censor
  rating, cast & credits, media, distributor and share terms, sales channel
  allow/disallow, cinema-wise interval override
- Show scheduling: create/edit, overlap validation, auto end time, seat-category
  pricing (incl. 3D), status, sales channel availability, copy-paste and bulk copy
- Tax configuration: GST slabs, service charge / TMC / CESS (net or gross),
  LBET (fixed or by film type), per-cinema show tax, effective dates, preview
- Vouchers: creation, rules, redemption, tracking
- Email: booking confirmation, cancellation/refund, voucher emails (SMTP)

### Reporting API (`services/reporting`)
- Read-only APIs: bookings, sales by cinema/screen/movie/show/channel,
  occupancy, tax summary, voucher usage, refunds, inventory stock and movement,
  date-range comparisons. Filters by date range, cinema, movie; paginated, exportable.

### Partner / sales channel API (`services/partner`)
- Shows, availability, hold, confirm, cancel for BookMyShow, District and the client's POS
- Per-partner API keys, IP allow-listing, request signing
- Partner-specific integration based on their documentation and sandbox access

### Inventory (`services/inventory` + admin screens)
- Product master: categories, types, UOM + conversions, brands, variants/SKUs, combos, images
- Recipe / BOM with versions and yield; automatic ingredient consumption
- Cinema-wise F&B menu and selling price
- Stores/warehouses, suppliers, purchase orders, GRN (batch, expiry), purchase returns
- Stock transfers, wastage and adjustments, stock ledger, current stock
- API for POS to record F&B sales and deduct stock

## In scope — frontend
- **Customer web app** (responsive, PWA): browse movies/shows by city and
  cinema, seat selection, payment, booking history, cancellation, vouchers,
  email + password login. Tenant branding applied automatically.
- **Admin dashboard**: all back office and inventory screens, drag-and-drop
  seat layout designer, day/week schedule view.

## Database, security, performance
- New SQL Server database, shared by all services, schema via Sequelize migrations
- Tenant isolation in the app layer **and** SQL Server Row-Level Security
- JWT access + refresh tokens, hashed passwords, RBAC, lockout on failed logins
- Parameterised queries only, input validation everywhere, secure headers,
  CORS restrictions, rate limiting per user / IP / partner key
- Audit trail for create/update/delete, price changes, refunds, privileged actions
- Indexes for show listing, seat maps and reports; no N+1; pagination everywhere
- Image uploads to the server's local shared folder: type/size validation,
  safe names, resized variants
- Performance target: **[X] concurrent users and [Y] bookings/minute** on the
  client's server (numbers to be confirmed), verified with a load test before handover

## Out of scope
- Caching layer (Redis etc.); deployment, hosting, DevOps; POS app; reporting UI; UAT testing
- Native Android/iOS apps; SMS/WhatsApp; customer OTP login; loyalty/CRM; dynamic pricing
- F&B ordering inside the customer app; KOT/KDS; finance, accounting, HR, payroll, assets, maintenance
- More than one payment gateway; tax approval workflows; data migration from existing systems
- Third-party fees and partner certification; ongoing support and maintenance

When a request falls outside this list, note it in [decisions.md](decisions.md)
under "Out-of-scope requests" instead of building it.

## Timeline
| Week | Deliverable |
| --- | --- |
| 1 | Finalise screens and fields, DB design, project setup, auth, tenancy and security foundation |
| 2–3 | Back office APIs + dashboard: masters, cinema, screens and seat layout, movies, tax |
| 4 | Show scheduling and pricing; booking engine and payment gateway |
| 5 | Customer booking web app; vouchers and email |
| 6 | Inventory APIs and dashboard screens |
| 7 | Partner / sales channel API, reporting APIs |
| 8 | Load test, security review, API docs, handover; client testing starts |
