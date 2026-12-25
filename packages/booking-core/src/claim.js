'use strict';
// Step 2 of a hold (docs/booking-engine.md → Hold): one transaction that takes all the asked seats or none.
// The order of the statements is the order of the locks used everywhere: Show, the buyer, SeatHold, ShowOnlineQuota,
// ShowSeat. Nothing here decides from a value read earlier: each write carries its own condition, and a row
// count that isn't the expected one throws, which rolls everything back.
const { currentTransaction } = require('@cbp/db');
const { ConflictError, NotFoundError, CODES } = require('@cbp/common/errors');
const { SALE_SIDES } = require('@cbp/common/constants');
const { rows, count } = require('./query');
const { ownerOf, mayUseCinema } = require('./seller');
const { lockAndAssertMayHold } = require('./hoarding');
const rules = require('./showRules');
const { FREE_SEATS_SQL } = require('./release');
const { holdView } = require('./holdView');

/** The price, or the show's opening, changed after the quote: quote again and claim again, once. */
class QuoteChangedError extends ConflictError {
  constructor() {
    super(CODES.PRICE_MISMATCH, 'The price of these seats has changed. Check it and try again.');
  }
}
/** The channel's seats of a category are used up; an expired hold may still be counted. */
class QuotaFullError extends ConflictError {
  constructor() {
    super(CODES.SEATS_UNAVAILABLE, 'Not enough seats are left on this channel.', { reason: 'QUOTA' });
  }
}
class SeatsTakenError extends ConflictError {
  constructor(details) {
    super(CODES.SEATS_UNAVAILABLE, 'Some of these seats are no longer available.', details);
  }
}

// A guest has one active hold per show; a new one replaces it. By its own index, so it never waits for the new
// hold of another buyer.
const END_OWN_HOLD_SQL = `UPDATE h
   SET Status = CASE WHEN h.ExpiresAtUtc < SYSUTCDATETIME() THEN 'EXPIRED' ELSE 'RELEASED' END, EndedAtUtc = SYSUTCDATETIME()
OUTPUT INSERTED.Id
  FROM dbo.SeatHold h WITH (ROWLOCK, FORCESEEK (UQ_SeatHold_TenantId_ShowId_GuestSessionId_Active (TenantId, ShowId, GuestSessionId)))
 WHERE h.TenantId = $tenantId AND h.ShowId = $showId AND h.GuestSessionId = $guestSessionId AND h.Status = 'ACTIVE';`;

// Money may be on its way: the order is open, or it is noted and not settled yet (D128).
const LIVE_PAYMENT_SQL = `SELECT COUNT(*) AS n FROM dbo.Payment
 WHERE TenantId = $tenantId AND HoldId = $holdId AND DuplicateOfId IS NULL
   AND (Status IN ('CREATED', 'PENDING') OR (CaptureSeenAtUtc IS NOT NULL AND Status <> 'CAPTURED'));`;

const INSERT_HOLD_SQL = `INSERT INTO dbo.SeatHold (TenantId, ShowId, SalesChannelId, Side, PartnerId, GuestSessionId, ExpiresAtUtc, SeatCount, TotalPaise)
OUTPUT INSERTED.Id, INSERTED.PublicId, INSERTED.Status, INSERTED.ExpiresAtUtc, INSERTED.TotalPaise
VALUES ($tenantId, $showId, $salesChannelId, $side, $partnerId, $guestSessionId,
        DATEADD(SECOND, $ttlSeconds, SYSUTCDATETIME()), $seatCount, $totalPaise);`;

// LOOP JOIN on both inserts is for their foreign keys: without it SQL Server may check them by scanning SeatHold,
// where it waits for the new rows of every other buyer, and two of them deadlock.
const INSERT_SEATS_SQL = `INSERT INTO dbo.SeatHoldSeat (HoldId, SeatId, TenantId, SeatLabel, SeatCategoryId, PricePaise, CgstPaise, SgstPaise,
       ServiceChargePaise, TmcPaise, CessPaise, LbetPaise, NetPaise, RoundingPaise, TaxableBasePaise, RebatePaise, PayablePaise,
       GstStateCode, LanguageCode, RebateApplicable, TaxProvider, TaxedAtUtc)
SELECT $holdId, x.SeatId, $tenantId, x.SeatLabel, x.SeatCategoryId, x.PricePaise, x.CgstPaise, x.SgstPaise,
       x.ServiceChargePaise, x.TmcPaise, x.CessPaise, x.LbetPaise, x.NetPaise, x.RoundingPaise, x.TaxableBasePaise, x.RebatePaise, x.PayablePaise,
       $gstStateCode, $languageCode, $rebateApplicable, x.TaxProvider, $taxedAtUtc
  FROM OPENJSON($seats) WITH (SeatId BIGINT, SeatLabel VARCHAR(10), SeatCategoryId INT, PricePaise BIGINT, CgstPaise BIGINT,
       SgstPaise BIGINT, ServiceChargePaise BIGINT, TmcPaise BIGINT, CessPaise BIGINT, LbetPaise BIGINT, NetPaise BIGINT,
       RoundingPaise SMALLINT, TaxableBasePaise BIGINT, RebatePaise BIGINT, PayablePaise BIGINT, TaxProvider VARCHAR(20)) x
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

const OWN_QUOTA_SQL = `SELECT SalesChannelId, SeatCategoryId, Seats FROM dbo.SeatHoldQuota
 WHERE TenantId = $tenantId AND HoldId = $holdId;`;

// One pass over the quota rows, in the order of the list (SeatCategoryId): giving back and then taking would
// cross with other buyers. A change upwards needs the room; one downwards always fits.
const CHANGE_QUOTA_SQL = `UPDATE q SET UsedSeats = q.UsedSeats + x.Change
  FROM OPENJSON($changes) WITH (SeatCategoryId INT, SalesChannelId INT, Change INT) x
  JOIN dbo.ShowOnlineQuota q WITH (ROWLOCK) ON q.TenantId = $tenantId AND q.ShowId = $showId
       AND q.SalesChannelId = x.SalesChannelId AND q.SeatCategoryId = x.SeatCategoryId
 WHERE x.Change < 0 OR q.LimitSeats IS NULL OR q.UsedSeats + x.Change <= q.LimitSeats
OPTION (LOOP JOIN, FORCE ORDER, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

const INSERT_QUOTA_SQL = `INSERT INTO dbo.SeatHoldQuota (HoldId, SeatCategoryId, TenantId, SalesChannelId, Seats)
SELECT $holdId, x.SeatCategoryId, $tenantId, $salesChannelId, x.Seats
  FROM OPENJSON($places) WITH (SeatCategoryId INT, Seats SMALLINT) x
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

// The claim itself. The hints keep it on the asked seats: a scan would lock the whole show's rows.
const CLAIM_SEATS_SQL = `UPDATE ss
   SET Status = 'HELD', HoldId = $holdId, HoldExpiresAtUtc = $expiresAtUtc, UpdatedAtUtc = SYSUTCDATETIME()
  FROM OPENJSON($seatIds) WITH (SeatId BIGINT '$') x
  JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
 WHERE ss.TenantId = $tenantId
   AND (ss.Status = 'AVAILABLE' OR (ss.Status = 'HELD' AND ss.HoldExpiresAtUtc < SYSUTCDATETIME()))
   AND ss.SeatBlockId IS NULL
   AND (($online = 1 AND ss.BlockedOnline = 0) OR ($online = 0 AND ss.BlockedPos = 0))
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

const COMPONENT_COLUMNS = Object.freeze({
  CGST: 'CgstPaise',
  SGST: 'SgstPaise',
  SERVICE_CHARGE: 'ServiceChargePaise',
  TMC: 'TmcPaise',
  CESS: 'CessPaise',
  LBET: 'LbetPaise',
});

/** The amounts of one seat exactly as the tax provider gave them: nothing is rounded or split here. */
function seatRow({ seatId, label, seatCategoryId, tax }) {
  const parts = Object.fromEntries(Object.values(COMPONENT_COLUMNS).map((column) => [column, 0]));
  for (const { code, amountPaise } of tax.components) {
    const column = COMPONENT_COLUMNS[code];
    if (!column) throw new Error(`No column for the tax component ${code}`);
    parts[column] = amountPaise;
  }
  return {
    SeatId: seatId,
    SeatLabel: label,
    SeatCategoryId: seatCategoryId,
    PricePaise: tax.sellingPricePaise,
    ...parts,
    NetPaise: tax.netTicketPaise,
    RoundingPaise: tax.roundingPaise,
    TaxableBasePaise: tax.taxableBasePaise,
    RebatePaise: tax.rebatePaise,
    PayablePaise: tax.receivablePaise,
    TaxProvider: tax.provider,
  };
}

const sameTime = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/** Seats per category, in SeatCategoryId order. */
function seatsPerCategory(seats) {
  const n = new Map();
  for (const s of seats) n.set(s.seatCategoryId, (n.get(s.seatCategoryId) ?? 0) + 1);
  return [...n].sort(([a], [b]) => a - b);
}

/**
 * What changes on each quota row: the new hold's places less those of the hold it replaces.
 * @param {{ SeatCategoryId: number, SalesChannelId: number, Seats: number }[]} taken
 * @param {{ SeatCategoryId: number, SalesChannelId: number, Seats: number }[]} givenBack
 */
function quotaChanges(taken, givenBack) {
  const byRow = new Map();
  const add = ({ SeatCategoryId, SalesChannelId }, n) => {
    const key = `${SeatCategoryId}:${SalesChannelId}`;
    const row = byRow.get(key) ?? { SeatCategoryId, SalesChannelId, Change: 0 };
    row.Change += n;
    byRow.set(key, row);
  };
  for (const t of taken) add(t, t.Seats);
  for (const g of givenBack) add(g, -g.Seats);
  return [...byRow.values()]
    .filter((r) => r.Change !== 0)
    .sort((a, b) => a.SeatCategoryId - b.SeatCategoryId || a.SalesChannelId - b.SalesChannelId);
}

/** The show with its lock, and everything staff can change meanwhile. These are the checks that count. */
async function lockAndCheck(ctx, seller, quote) {
  const show = await rules.lockShow(ctx, quote.showId);
  if (!show || !mayUseCinema(ctx, seller, show.CinemaId)) throw new NotFoundError('Show not found.');
  rules.assertOnSale(show, seller.side, show.NowUtc);
  await rules.assertChannelSells(ctx, seller, { showId: quote.showId, movieId: show.MovieId });
  const categories = await rules.loadCategories(ctx, seller, quote.showId);
  const samePrices = quote.seats.every(
    (s) => categories.get(s.seatCategoryId)?.pricePaise === s.tax.sellingPricePaise,
  );
  // A show taken off sale, changed and opened again can have the same price and another tax.
  if (!samePrices || !sameTime(show.OpenedAtUtc, quote.openedAtUtc)) throw new QuoteChangedError();
  const asked = seatsPerCategory(quote.seats);
  const waiting = asked.map(([id]) => ({ id, ...categories.get(id) })).filter((c) => c.notOpenYet);
  if (waiting.length)
    throw new ConflictError(CODES.SEATS_UNAVAILABLE, 'These seats are not on sale on this channel yet.', {
      reason: 'NOT_OPEN_YET',
      categories: waiting.map((c) => ({ seatCategoryId: c.id, opensAtUtc: c.opensAtUtc })),
    });
  // Only a limited category is counted, so buyers don't queue for a row that limits nothing.
  return asked
    .filter(([id]) => categories.get(id).limitSeats !== null)
    .map(([SeatCategoryId, Seats]) => ({ SeatCategoryId, SalesChannelId: seller.salesChannelId, Seats }));
}

/** Ends the guest's earlier hold for the show, or 409 while its payment may still arrive. */
async function endOwnHold(ctx, { guestSessionId }, showId) {
  if (guestSessionId === null) return null;
  const [old] = await rows(END_OWN_HOLD_SQL, { tenantId: ctx.tenantId, showId, guestSessionId });
  if (!old) return null;
  // A new statement after the hold is locked, so a payment that was just being started is seen.
  if (await count(LIVE_PAYMENT_SQL, { tenantId: ctx.tenantId, holdId: old.Id }))
    throw new ConflictError(CODES.CONFLICT, 'A payment for your earlier seats is still running.', {
      reason: 'PAYMENT_IN_PROGRESS',
    });
  return old.Id;
}

/**
 * Take the quoted seats. Runs in the caller's transaction, which must roll back when it throws; `hold` (hold.js)
 * is the way to call it.
 * @param {object} ctx
 * @param {import('./seller').Seller} seller
 * @param {Awaited<ReturnType<ReturnType<typeof import('./quote').createQuote>>>} quote
 */
async function claim(ctx, seller, quote) {
  if (!currentTransaction()) throw new Error('claim runs inside the transaction that stores its answer');
  const owner = ownerOf(seller);
  const { showId, seats, facts } = quote;
  const { tenantId } = ctx;

  const places = await lockAndCheck(ctx, seller, quote);
  const ttlSeconds = await lockAndAssertMayHold(ctx, owner, showId, seats.length, quote.limits);
  const oldHoldId = await endOwnHold(ctx, owner, showId);

  const [hold] = await rows(INSERT_HOLD_SQL, {
    tenantId,
    showId,
    salesChannelId: seller.salesChannelId,
    side: seller.side,
    ...owner,
    ttlSeconds,
    seatCount: seats.length,
    totalPaise: quote.totalPaise,
  });
  const holdId = hold.Id;
  const seatRows = seats.map(seatRow);
  await count(INSERT_SEATS_SQL, {
    tenantId,
    holdId,
    seats: JSON.stringify(seatRows),
    gstStateCode: facts.gstStateCode,
    languageCode: facts.languageCode,
    rebateApplicable: facts.rebateApplicable ? 1 : 0,
    taxedAtUtc: quote.taxedAtUtc,
  });

  const givenBack = oldHoldId ? await rows(OWN_QUOTA_SQL, { tenantId, holdId: oldHoldId }) : [];
  const changes = quotaChanges(places, givenBack);
  if (changes.length) {
    const changed = await count(CHANGE_QUOTA_SQL, { tenantId, showId, changes: JSON.stringify(changes) });
    if (changed !== changes.length) throw new QuotaFullError();
  }
  if (places.length)
    await count(INSERT_QUOTA_SQL, {
      tenantId,
      holdId,
      salesChannelId: seller.salesChannelId,
      places: JSON.stringify(places),
    });

  if (oldHoldId) await count(FREE_SEATS_SQL, { tenantId, showId, holdId: oldHoldId });
  const claimed = await count(CLAIM_SEATS_SQL, {
    tenantId,
    showId,
    holdId,
    expiresAtUtc: hold.ExpiresAtUtc,
    seatIds: JSON.stringify(seats.map((s) => s.seatId)),
    online: seller.side === SALE_SIDES.ONLINE ? 1 : 0,
  });
  if (claimed !== seats.length) throw new SeatsTakenError();

  return holdView(
    { ...hold, ShowId: showId },
    seatRows.map((r, i) => ({ ...r, Category: seats[i].category })),
  );
}

module.exports = { claim, quotaChanges, seatRow, QuoteChangedError, QuotaFullError, SeatsTakenError };
