# Scope

Source: **Scope of Work v2** (15 Dec 2026, from the 10 Dec review meeting):
[reference/scope/Scope_of_Work_Cinema_Ticketing_v2.pdf](reference/scope/Scope_of_Work_Cinema_Ticketing_v2.pdf).
It replaces the original 8-week scope (D73). Where this page and the PDF disagree, the PDF wins and this
page is fixed.

## Overview

A BookMyShow-style ticketing platform that one installation serves to many cinema companies (tenants).
Work runs one topic at a time: the client shares a topic → we build it the next day → we review it
together that evening → next topic (D78). Anything new goes onto the topic list in order.

## Who does what

| We deliver | Client team handles |
| --- | --- |
| Admin application (frontend + backend APIs) for every Phase 1 screen | Table and stored-procedure designs per topic (we build them as migrations, D74, Q30) |
| Booking engine and its APIs for online, BookMyShow, District and POS | A short spec per topic (plus reference videos, e.g. the Vista layout designer, show copy-paste) |
| API documentation published as a URL + a document for partners | Hosting the application and APIs on their server |
| Calls to the client's stored procedures (tax, rebate) | A 15–20 min review of each day's work |
| Daily demo of finished work; fixes for review comments | Payment gateway, SMTP and partner (BookMyShow / District) access |

## Phase 1A — admin application

### Masters (drop-downs)
- Country, state, city, area, territory, film territory, currency, time zone; PIN code lookup over the client's districts,
  PIN codes and villages (D103)
- Cinema type, cinema tier (Tier 1–4), cinema grade (A+, A, B+, B, C; D101), payment mode, payment gateway,
  bank, sales channel and the modules it sells, business hours (D102)
- Company (parent of cinemas, with state-wise GST), brand, cinema operating hours
- Film masters: movie format (2D, 3D, IMAX, 4DX), sound format, projection type (DCI / non-DCI), film
  industry, genre, censor rating, movie language with language codes, distributor

### Cinema and screens
- Cinema setup under a company
- Screen categories: name, colour, seat icon image stored in the database (so POS, website and partners
  show the same icon, D80), show-online flag
- Screen: cinema, code, name, seat count, width/height, screen type, allowed formats (e.g. 3D or not)
- Screen layouts saved as versions with start and end dates, so a layout can change in future without
  affecting past shows

### Seat layout designer
- Mark the whole auditorium, then select seats and assign their category
- Different categories (and prices) within one row
- Wheelchair and companion seats as extra markings on any category
- Row labels, gaps, auto-numbering left→right or right→left
- Preview as customers will see it

### Seat rules
- Per cinema, screen, category and seat: block online only, or block POS / box office only
- House seats auto-released a set number of minutes before the show, by day of week and date range
- Broken seats with from/to dates and reason; a setting to show customers a seat is broken (never selectable)
- Seat status history (who blocked or released what, and when)

### Film master
- Details, allowed languages, formats, sound format, censor rating and certificate upload, duration,
  interval, credits
- Cast and crew, media, distributor
- Rebate tab (state-wise): saving a rebate asks whether past bookings should be corrected (Yes/No); the
  correction runs through the client's procedure (D76, Q32)

### Show creation and schedule
- Add/edit show: cinema, screen, film; one language per show from the film's allowed languages; 3D only
  when both screen and film allow it; sound format, censor, interval and credits editable per show
- Price per seat category with an extra amount for 3D shows (D124); tax from the client's tax procedure (D75, D77)
- Sales channels per show; flags such as special show or paid preview (for reporting)
- Schedule manager: day and week view by screen; copy/paste a show; copy previous/next day; bulk copy
- Copying to a screen with different seat categories leaves prices blank; the show cannot open until priced
- Opening a show for sale creates one row per seat (ShowSeat), which the booking engine uses for seat status

## Phase 1B — booking engine and APIs
- Show and seat availability APIs (film, language, format, timing, censor, seat layout with categories and icons)
- Seat hold and release with automatic expiry; seat status available, blocked, held, sold
- No double booking across all channels (online, POS, BookMyShow, District)
- Safe retries: repeating a request never creates a second booking or payment
- One payment gateway (client's choice): confirmation, and an automatic refund only when a payment got no ticket.
  All other refunds are paid at the box office (D107)
- Ticket price and full tax breakup saved on every booking line exactly as the tax procedure returns it
- Partner API for BookMyShow / District / POS with secure keys, stable long-term
- API documentation published as a URL with examples
- Booking messages (email first, then WhatsApp and SMS), switched on or off per company, and vouchers (D129)
- Price history: every price change recorded, so dynamic pricing can come later without changing the
  partner APIs. **The pricing approach is agreed before the booking engine is built (Q33).**

## Quality and security (everything)
- Multi-tenant: each company sees only its data; every query filtered by tenant (app layer + RLS)
- Login with roles and permissions per user and cinema; secure password storage; rate limiting
- Parameterised queries only; validated input on every API
- No per-row database calls; paginated lists
- Audit trail for changes to masters, prices, seat blocks and refunds

## Planned after Phase 1 (one by one, in the client's order)
- Full rebate correction workflow (maker / checker / approver, session close and reopen, refund liability)
- Dynamic pricing rules
- POS application, customer website and mobile application
- Reporting APIs, F&B and inventory
- Dual display / second screen and self-ordering
- Company logo and colours in the customer app

The `services/inventory` and `services/reporting` skeletons stay in the repo but get no feature work in
Phase 1. The in-house tax engine is frozen (D75).

## Out of scope
- Caching layer (Redis etc.); hosting and deployment (we hand over build/run docs)
- More than one payment gateway; data migration from existing systems
- Third-party fees and partner certification; ongoing support and maintenance

When a request falls outside this page, log it in [decisions.md](decisions.md) under "Out-of-scope
requests" instead of building it.
