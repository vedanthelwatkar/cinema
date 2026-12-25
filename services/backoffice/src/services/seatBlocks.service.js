'use strict';
// Seat blocks (BROKEN / HOUSE / VIP) and seat status history (docs/backoffice.md → Screens &
// seat layout; mockup ScreenCategory_Layout 9–10, D42).
//   GET  /screens/:id/seat-blocks                 paginated, filter active / seatId
//   POST /screens/:id/seat-blocks                 block 1..1000 seats of a layout in use or scheduled
//   POST /screens/:id/seat-blocks/release         release 1..1000 blocks, all or none
//   POST /screens/:id/seat-blocks/:blockId/release
//   GET  /screens/:id/seats/:seatId/history       paginated SeatStatusHistory
// Every block and release writes SeatStatusHistory in the same transaction. Blocks for many
// seats are inserted with one statement (OPENJSON) that also writes their history rows.
// The seats are read with LOCK.UPDATE, so two overlapping blocks of the same seat can't both
// pass the overlap check.
//
// Open shows (D90, D97): creating or releasing a block stores the block that now covers each seat on
// ShowSeat, beside the sale state (showSeats.js). A booked seat refuses the whole block.
// Publishing a layout copies its blocks to the new version (D92, screenLayouts.service.js). The copies
// and their original (CarriedFromId) are one blocked chair: they are released together, and the history
// is written on the original only.
const {
  withTransaction,
  withDeadlockRetry,
  withTenant,
  getModels,
  getSequelize,
  QueryTypes,
  Op,
  LOCK,
} = require('@cbp/db');
const { isoOrNull } = require('@cbp/common/time');
const { SEAT_SALE_STATUS } = require('@cbp/common/constants');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult, encodeCursor } = require('@cbp/common/pagination');
const { BLOCK_SORT } = require('../validators/screens.validators');
const { NotFoundError, ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { clockOfScreen } = require('./cinemaClock');
const { lockScreen } = require('./screenLock');
const { versionsInUse } = require('./layoutVersions');
const { recalculateBlocks } = require('./showSeats');

// Updating many seats of many shows can deadlock with a hold: run it again (D93).
const inTransaction = (ctx, fn) => withDeadlockRetry(() => withTransaction(ctx, fn));

const BLOCK_ATTRS = [
  'Id',
  'ScreenId',
  'SeatId',
  'Reason',
  'FromUtc',
  'ToUtc',
  'Note',
  'ReleasedAtUtc',
  'CreatedAtUtc',
  'CarriedFromId',
];

// A53: up to 1000 seat ids go in as ONE JSON parameter (OPENJSON), not an IN list of up to 1000
// parameters: one cached plan whatever the count, and far from the 2100-parameter limit.
// Seats of the versions in use or scheduled (layoutVersions.js; D87: the latest published version may
// start in the future, while today's shows use the one before it).
// UPDLOCK on the seats serialises blocks of the same seats.
// A couple seat comes with its other half: they are only sold together, so half a pair would look free and be
// refused to everyone (D122).
const BLOCK_SEATS_SQL = `SELECT s.Id, s.Label, s.ScreenLayoutId FROM dbo.Seat s WITH (UPDLOCK, ROWLOCK)
WHERE s.TenantId = $tenantId AND s.ScreenId = $screenId
  AND s.ScreenLayoutId IN (SELECT CAST([value] AS INT) FROM OPENJSON($layoutIds))
  AND (s.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON($seatIds))
    OR EXISTS (SELECT 1 FROM dbo.Seat p WHERE p.TenantId = s.TenantId AND p.ScreenLayoutId = s.ScreenLayoutId
         AND p.CoupleGroup = s.CoupleGroup AND p.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON($seatIds))));`;

// Overlap with an unreleased block of the SAME reason (S9): a house or VIP seat can break, and must
// be blockable as BROKEN, or releasing the house seats would put it on sale.
// existing.From < new.To AND (existing.To IS NULL OR existing.To > new.From).
const BLOCK_CLASHES_SQL = `SELECT b.Id, b.SeatId FROM dbo.SeatBlock b
WHERE b.TenantId = $tenantId AND b.ScreenId = $screenId AND b.ReleasedAtUtc IS NULL AND b.Reason = $reason
  AND b.SeatId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON($seatIds))
  AND (b.ToUtc IS NULL OR b.ToUtc > $fromUtc)
  AND ($toUtc IS NULL OR b.FromUtc < $toUtc);`;

// The history says what the seat was and became at this moment: a block that starts later changes nothing yet (the
// row names the block, and with it the time it covers).
const INSERT_BLOCKS_SQL = `DECLARE @now DATETIME2(3) = SYSUTCDATETIME();
DECLARE @ins TABLE (Id BIGINT NOT NULL, SeatId BIGINT NOT NULL);
INSERT INTO dbo.SeatBlock (TenantId, ScreenId, SeatId, Reason, FromUtc, ToUtc, Note, CreatedBy)
OUTPUT INSERTED.Id, INSERTED.SeatId INTO @ins
SELECT $tenantId, $screenId, j.SeatId, $reason, $fromUtc, $toUtc, $note, $userId
  FROM OPENJSON($seatIds) WITH (SeatId BIGINT '$') AS j;
INSERT INTO dbo.SeatStatusHistory (TenantId, ScreenId, SeatId, SeatBlockId, OldStatus, NewStatus, Reason, Note, ByUserId)
SELECT $tenantId, $screenId, i.SeatId, i.Id, was.Status, CASE WHEN $fromUtc <= @now THEN 'BLOCKED' ELSE was.Status END,
       $reason, $note, $userId
  FROM @ins AS i
 CROSS APPLY (SELECT CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatBlock o WHERE o.TenantId = $tenantId AND o.ScreenId = $screenId
                AND o.SeatId = i.SeatId AND o.Id <> i.Id AND o.ReleasedAtUtc IS NULL
                AND o.FromUtc <= @now AND (o.ToUtc IS NULL OR o.ToUtc > @now))
              THEN 'BLOCKED' ELSE 'AVAILABLE' END AS Status) AS was;
SELECT Id, SeatId FROM @ins ORDER BY SeatId;`;

// Releases of different blocks of one seat, and a new block on it, go one after the other, on the same
// row lock as BLOCK_SEATS_SQL. Otherwise two releases at once each see the other block still there.
// @roots: the originals of the blocks asked for; every row of one blocked chair names the same one. The other half
// of a couple seat, blocked with it for the same reason and time, goes too (D122). Another layout version can pair
// that half with a third chair, so this goes on until no partner is left.
const ROOTS_SQL = `DECLARE @added INT = 1;
DECLARE @roots TABLE (Id BIGINT NOT NULL PRIMARY KEY);
INSERT INTO @roots (Id) SELECT DISTINCT ISNULL(b.CarriedFromId, b.Id) FROM dbo.SeatBlock b
 WHERE b.TenantId = $tenantId AND b.ScreenId = $screenId
   AND b.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON($blockIds));
WHILE @added > 0
BEGIN
INSERT INTO @roots (Id)
SELECT DISTINCT ISNULL(o.CarriedFromId, o.Id)
  FROM @roots r
  JOIN dbo.SeatBlock b ON b.TenantId = $tenantId AND b.ScreenId = $screenId AND (b.Id = r.Id OR b.CarriedFromId = r.Id)
  JOIN dbo.Seat s ON s.TenantId = b.TenantId AND s.Id = b.SeatId AND s.CoupleGroup IS NOT NULL
  JOIN dbo.Seat p ON p.TenantId = s.TenantId AND p.ScreenLayoutId = s.ScreenLayoutId AND p.CoupleGroup = s.CoupleGroup AND p.Id <> s.Id
  JOIN dbo.SeatBlock o ON o.TenantId = p.TenantId AND o.SeatId = p.Id AND o.ReleasedAtUtc IS NULL AND o.Reason = b.Reason
       AND o.FromUtc = b.FromUtc AND (o.ToUtc = b.ToUtc OR (o.ToUtc IS NULL AND b.ToUtc IS NULL))
 WHERE NOT EXISTS (SELECT 1 FROM @roots x WHERE x.Id = ISNULL(o.CarriedFromId, o.Id));
SET @added = @@ROWCOUNT;
END;`;
// tenancy-check: allow ROOTS_SQL is the constant above, no value goes into the text
const LOCK_BLOCKED_SEATS_SQL = `${ROOTS_SQL}
SELECT s.Id FROM dbo.Seat s WITH (UPDLOCK, ROWLOCK)
 WHERE s.TenantId = $tenantId AND s.ScreenId = $screenId AND s.Id IN (
   SELECT b.SeatId FROM dbo.SeatBlock b JOIN @roots r ON b.Id = r.Id OR b.CarriedFromId = r.Id
    WHERE b.TenantId = $tenantId AND b.ScreenId = $screenId AND b.ReleasedAtUtc IS NULL)
 ORDER BY s.Id;`;

// Compare-and-set: only an unreleased block that has not ended, by the database's clock in the same
// UPDATE (A40), with its original and copies (D92). One history row per chair goes in with it, on the
// original. S9: a seat can be under blocks of different reasons, and stays BLOCKED while another unreleased one,
// on its seat in any layout version, covers this moment.
// tenancy-check: allow ROOTS_SQL is the constant above, no value goes into the text
const RELEASE_BLOCKS_SQL = `${ROOTS_SQL}
DECLARE @now DATETIME2(3) = SYSUTCDATETIME();
DECLARE @done TABLE (Id BIGINT NOT NULL, RootId BIGINT NOT NULL);
UPDATE b SET ReleasedAtUtc = @now, ReleasedBy = $userId
OUTPUT INSERTED.Id, ISNULL(INSERTED.CarriedFromId, INSERTED.Id) INTO @done
  FROM dbo.SeatBlock b JOIN @roots r ON b.Id = r.Id OR b.CarriedFromId = r.Id
 WHERE b.TenantId = $tenantId AND b.ScreenId = $screenId AND b.ReleasedAtUtc IS NULL
   AND (b.ToUtc IS NULL OR b.ToUtc > @now);
INSERT INTO dbo.SeatStatusHistory (TenantId, ScreenId, SeatId, SeatBlockId, OldStatus, NewStatus, Reason, ByUserId)
SELECT $tenantId, $screenId, b.SeatId, b.Id, CASE WHEN b.FromUtc <= @now THEN 'BLOCKED' ELSE still.Status END, still.Status,
       b.Reason, $userId
  FROM dbo.SeatBlock b
 CROSS APPLY (SELECT CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatBlock o
             WHERE o.TenantId = $tenantId AND o.ScreenId = $screenId AND o.ReleasedAtUtc IS NULL
               AND o.SeatId IN (SELECT x.SeatId FROM @done d JOIN dbo.SeatBlock x ON x.TenantId = $tenantId AND x.Id = d.Id
                                 WHERE d.RootId = b.Id)
               AND o.FromUtc <= @now AND (o.ToUtc IS NULL OR o.ToUtc > @now))
            THEN 'BLOCKED' ELSE 'AVAILABLE' END AS Status) AS still
 WHERE b.TenantId = $tenantId AND b.Id IN (SELECT RootId FROM @done);
SELECT b.Id, b.ScreenId, b.SeatId, b.Reason, b.FromUtc, b.ToUtc, b.Note, b.ReleasedAtUtc, b.CreatedAtUtc,
       b.CarriedFromId, s.Label
  FROM @done AS d
  JOIN dbo.SeatBlock b ON b.TenantId = $tenantId AND b.Id = d.Id
  JOIN dbo.Seat s ON s.TenantId = b.TenantId AND s.Id = b.SeatId
 ORDER BY s.Label, b.Id;`;

// D111: each layout version has its own seats, so shows opened on another version go on selling the chairs with
// these labels. Named, not blocked: the chair may be somewhere else there. BROKEN is the only reason that
// matters beside another block; a released house seat is on sale on purpose.
const OTHER_LAYOUTS_SQL = `SELECT DISTINCT l.Id AS LayoutId, l.Version, s.Label
  FROM dbo.Show sh
  JOIN dbo.ScreenLayout l ON l.TenantId = sh.TenantId AND l.Id = sh.ScreenLayoutId
  JOIN dbo.Seat s ON s.TenantId = sh.TenantId AND s.ScreenLayoutId = sh.ScreenLayoutId
  JOIN dbo.ShowSeat ss ON ss.TenantId = sh.TenantId AND ss.ShowId = sh.Id AND ss.SeatId = s.Id
 WHERE sh.TenantId = $tenantId AND sh.ScreenId = $screenId AND sh.EndsAtUtc > SYSUTCDATETIME()
   AND (sh.Status = 'OPEN' OR (sh.Status = 'CLOSED' AND sh.StartsAtUtc > SYSUTCDATETIME()))
   AND sh.EndsAtUtc > $fromUtc AND ($toUtc IS NULL OR sh.StartsAtUtc < $toUtc)
   AND s.Id NOT IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON($seatIds))
   AND s.Label IN (SELECT CAST([value] AS VARCHAR(10)) FROM OPENJSON($labels))
   AND (ss.BlockReason IS NULL OR ($reason = 'BROKEN' AND ss.BlockReason <> 'BROKEN'))
   AND ($reason <> 'HOUSE' OR sh.HouseSeatsReleasedAtUtc IS NULL)
 ORDER BY l.Version, s.Label;`;

// Enough to name the shows in a 409; how many there are doesn't change the answer.
const MAX_NAMED_SHOWS = 100;
// A block may start a little in the past (the seat broke this morning), never long ago.
const MAX_BACKDATE_MS = 24 * 60 * 60 * 1000;

function blockDto(r, label) {
  return {
    id: Number(r.Id),
    screenId: r.ScreenId,
    seatId: Number(r.SeatId),
    seatLabel: label || null,
    reason: r.Reason,
    fromUtc: isoOrNull(r.FromUtc),
    toUtc: isoOrNull(r.ToUtc),
    note: r.Note || null,
    releasedAtUtc: isoOrNull(r.ReleasedAtUtc),
    createdAtUtc: isoOrNull(r.CreatedAtUtc),
    carriedFromId: r.CarriedFromId ? Number(r.CarriedFromId) : null,
  };
}

/**
 * @param {ReturnType<import('../masters/createMasterService').createMasterService>} screens
 */
function createSeatBlocks(screens) {
  const m = () => getModels();

  async function labelsOf(ctx, seatIds) {
    if (!seatIds.length) return new Map();
    const seats = await m().Seat.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: seatIds } }),
      attributes: ['Id', 'Label'],
    });
    return new Map(seats.map((s) => [Number(s.Id), s.Label]));
  }

  async function list(ctx, screenId, query) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      const where = { ScreenId: screenId };
      if (query.seatId !== undefined) where.SeatId = query.seatId;
      const now = new Date();
      if (query.active === true) {
        where.ReleasedAtUtc = null;
        where[Op.or] = [{ ToUtc: null }, { ToUtc: { [Op.gt]: now } }];
      } else if (query.active === false) {
        where[Op.or] = [{ ReleasedAtUtc: { [Op.ne]: null } }, { ToUtc: { [Op.lte]: now } }];
      }
      const { rows, count } = await m().SeatBlock.findAndCountAll({
        where: withTenant(ctx, where),
        attributes: BLOCK_ATTRS,
        ...toFindOptions(query, BLOCK_SORT),
      });
      const labels = await labelsOf(ctx, [...new Set(rows.map((r) => Number(r.SeatId)))]);
      return pageResult(
        rows.map((r) => blockDto(r, labels.get(Number(r.SeatId)))),
        count,
        query,
      );
    });
  }

  /** The same seat labels still on sale in shows of other layout versions: [{ screenLayoutId, version, seatLabels }]. */
  async function onOtherLayouts(ctx, screenId, { seats, reason, fromUtc, toUtc }) {
    const rows = await getSequelize().query(OTHER_LAYOUTS_SQL, {
      bind: {
        tenantId: ctx.tenantId,
        screenId,
        seatIds: JSON.stringify(seats.map((s) => Number(s.Id))),
        labels: JSON.stringify([...new Set(seats.map((s) => s.Label))]),
        reason,
        fromUtc,
        toUtc,
      },
      type: QueryTypes.SELECT,
    });
    const byLayout = new Map();
    for (const r of rows) {
      if (!byLayout.has(r.LayoutId))
        byLayout.set(r.LayoutId, { screenLayoutId: r.LayoutId, version: r.Version, seatLabels: [] });
      byLayout.get(r.LayoutId).seatLabels.push(r.Label);
    }
    return [...byLayout.values()];
  }

  /** 409 naming the booked seats and the first shows they are booked for. Thrown, so the block is rolled back. */
  async function bookedError(ctx, booked, labels) {
    const showIds = [...new Set(booked.map((r) => r.ShowId))].slice(0, MAX_NAMED_SHOWS);
    const shows = await m().Show.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: showIds } }),
      attributes: ['Id', 'StartsAtUtc'],
      order: [['StartsAtUtc', 'ASC']],
    });
    return new ConflictError(CODES.CONFLICT, 'Some of these seats are already booked in this period.', {
      reason: 'SEATS_BOOKED',
      seats: [...new Set(booked.map((r) => labels.get(Number(r.SeatId))))].sort(),
      shows: shows.map((s) => ({ id: s.Id, startsAtUtc: isoOrNull(s.StartsAtUtc) })),
    });
  }

  async function create(ctx, screenId, input) {
    const fromUtc = new Date(input.fromUtc);
    const toUtc = input.toUtc ? new Date(input.toUtc) : null;
    const now = Date.now();
    const bad = [];
    if (fromUtc.getTime() < now - MAX_BACKDATE_MS)
      bad.push({
        path: 'body.fromUtc',
        message: 'must not be more than 24 hours in the past',
        type: 'date.min',
      });
    if (toUtc && toUtc <= fromUtc)
      bad.push({ path: 'body.toUtc', message: 'must be after fromUtc', type: 'date.greater' });
    else if (toUtc && toUtc.getTime() <= now)
      bad.push({ path: 'body.toUtc', message: 'must be in the future', type: 'date.min' });
    if (bad.length) throw new ValidationError('Request validation failed.', bad);
    return inTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      await lockScreen(ctx, screenId);
      // Second wall behind the screen lock: a publish X-locks this row.
      const current = await m().ScreenLayout.findOne({
        where: withTenant(ctx, { ScreenId: screenId, IsCurrent: true }),
        attributes: ['Id'],
        ...LOCK.HOLD,
      });
      if (!current)
        throw new ConflictError(CODES.CONFLICT, 'Publish a seat layout for this screen first.', {
          reason: 'NO_LAYOUT',
        });
      const clock = await clockOfScreen(ctx, screenId);
      const versions = await versionsInUse(ctx, [screenId], clock.today());
      const seats = await getSequelize().query(BLOCK_SEATS_SQL, {
        bind: {
          tenantId: ctx.tenantId,
          screenId,
          layoutIds: JSON.stringify(versions.map((v) => v.id)),
          seatIds: JSON.stringify(input.seatIds),
        },
        type: QueryTypes.SELECT,
      });
      const found = new Map(seats.map((s) => [Number(s.Id), s.Label]));
      const allIds = [...found.keys()];
      const allIdsJson = JSON.stringify(allIds);
      const missing = input.seatIds
        .map((id, i) => [id, i])
        .filter(([id]) => !found.has(id))
        .slice(0, 100)
        .map(([, i]) => ({
          path: `body.seatIds.${i}`,
          message: "is not a seat of this screen's current or scheduled layout",
          type: 'ref.invalid',
        }));
      if (missing.length) throw new ValidationError('Request validation failed.', missing);
      // The same rule as publishing over a block: it may not run on after its layout ends, except to the end
      // of the last show on it.
      const seatLayouts = new Set(seats.map((s) => s.ScreenLayoutId));
      const picked = versions.filter((v) => seatLayouts.has(v.id));
      const lastDay = toUtc && clock.dateOf(new Date(toUtc.getTime() - 1));
      const runsOn = (v) =>
        v.to && (!toUtc || (lastDay > v.to && !(v.lastShowEndsAtUtc && toUtc <= v.lastShowEndsAtUtc)));
      const lastDate = picked
        .filter(runsOn)
        .map((v) => v.to)
        .sort()[0];
      if (lastDate)
        throw new ValidationError('Request validation failed.', [
          {
            path: 'body.toUtc',
            message: `must end with this layout, whose last day is ${lastDate}; block the seats of the next layout separately`,
            type: 'date.max',
          },
        ]);
      // Nor end before it starts: it would block nothing, yet stop the version from being taken back.
      const firstDate = picked
        .map((v) => v.from)
        .filter(Boolean)
        .sort()
        .at(-1);
      if (firstDate && toUtc && lastDay < firstDate)
        throw new ValidationError('Request validation failed.', [
          {
            path: 'body.toUtc',
            message: `must reach this layout's first day, ${firstDate}; block the seats of the layout in use before it separately`,
            type: 'date.min',
          },
        ]);

      const clashes = await getSequelize().query(BLOCK_CLASHES_SQL, {
        bind: {
          tenantId: ctx.tenantId,
          screenId,
          seatIds: allIdsJson,
          reason: input.reason,
          fromUtc,
          toUtc: toUtc || null,
        },
        type: QueryTypes.SELECT,
      });
      if (clashes.length)
        throw new ConflictError(
          CODES.CONFLICT,
          'Some seats are already blocked for this reason in this period.',
          {
            reason: 'OVERLAP',
            seats: [...new Set(clashes.map((c) => found.get(Number(c.SeatId))))].sort(),
          },
        );

      const created = await getSequelize().query(INSERT_BLOCKS_SQL, {
        bind: {
          tenantId: ctx.tenantId,
          screenId,
          seatIds: allIdsJson,
          reason: input.reason,
          fromUtc,
          toUtc,
          note: input.note,
          userId: ctx.userId,
        },
        type: QueryTypes.SELECT,
      });
      // Update first, then look at the sale state it returns: a check before could miss a booking (D97).
      const touched = await recalculateBlocks(ctx, screenId, {
        seatIds: allIds,
        fromUtc,
        toUtc,
        touchAll: true,
      });
      // A HOUSE block doesn't cover a show whose house seats were released.
      const covered = touched.filter((r) => input.reason !== 'HOUSE' || !r.HouseSeatsReleased);
      const booked = covered.filter((r) => r.Status === SEAT_SALE_STATUS.BOOKED);
      if (booked.length) throw await bookedError(ctx, booked, found);
      const otherLayouts = await onOtherLayouts(ctx, screenId, {
        seats,
        reason: input.reason,
        fromUtc,
        toUtc,
      });
      await audit(ctx, {
        action: 'SEATS_BLOCKED',
        entity: 'Screen',
        entityId: screenId,
        after: {
          reason: input.reason,
          fromUtc: fromUtc.toISOString(),
          toUtc: toUtc ? toUtc.toISOString() : null,
          seats: [...found.values()],
        },
      });
      return {
        items: created.map((c) =>
          blockDto(
            {
              Id: c.Id,
              ScreenId: screenId,
              SeatId: c.SeatId,
              Reason: input.reason,
              FromUtc: fromUtc,
              ToUtc: toUtc,
              Note: input.note,
              ReleasedAtUtc: null,
              CreatedAtUtc: new Date(),
            },
            found.get(Number(c.SeatId)),
          ),
        ),
        // Blocked, but the hold may still finish: the customer may already have paid.
        heldSeats: covered
          .filter((r) => r.Status === SEAT_SALE_STATUS.HELD)
          .map((r) => ({ showId: r.ShowId, seatLabel: found.get(Number(r.SeatId)) })),
        otherLayouts,
      };
    });
  }

  /**
   * Release blocks of a screen, all of them or none (D87). One block and many go through here, so
   * both answer and audit the same. 404 when any is unknown; otherwise 409 naming the ones that
   * weren't released: RELEASED when any was released before, ENDED when they only ran out.
   * Their originals and copies on other layout versions go with them, and the other half of a couple seat.
   * @returns the blocks asked for in `released`, and in `partners` one block per other half
   */
  async function releaseBlocks(ctx, screenId, blockIds) {
    return inTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      await lockScreen(ctx, screenId);
      const ids = JSON.stringify(blockIds);
      await getSequelize().query(LOCK_BLOCKED_SEATS_SQL, {
        bind: { tenantId: ctx.tenantId, screenId, blockIds: ids },
        type: QueryTypes.SELECT,
      });
      const all = await getSequelize().query(RELEASE_BLOCKS_SQL, {
        bind: { tenantId: ctx.tenantId, screenId, blockIds: ids, userId: ctx.userId },
        type: QueryTypes.SELECT,
      });
      const asked = new Set(blockIds);
      const released = all.filter((b) => asked.has(Number(b.Id)));
      if (released.length !== blockIds.length) throw await notReleased(ctx, screenId, blockIds, released);
      await recalculateBlocks(ctx, screenId, { seatIds: [...new Set(all.map((b) => Number(b.SeatId)))] });
      const labels = new Set(released.map((b) => b.Label));
      const partners = all.filter((b) => !labels.has(b.Label) && labels.add(b.Label));
      await audit(ctx, {
        action: 'SEATS_UNBLOCKED',
        entity: 'Screen',
        entityId: screenId,
        before: {
          blocks: [...released, ...partners].map((b) => ({
            id: Number(b.Id),
            seat: b.Label,
            reason: b.Reason,
            fromUtc: isoOrNull(b.FromUtc),
            toUtc: isoOrNull(b.ToUtc),
          })),
        },
      });
      return { released, partners };
    });
  }

  async function notReleased(ctx, screenId, blockIds, released) {
    const done = new Set(released.map((r) => Number(r.Id)));
    const left = blockIds.filter((id) => !done.has(id));
    const rows = await m().SeatBlock.findAll({
      where: withTenant(ctx, { ScreenId: screenId, Id: { [Op.in]: left } }),
      attributes: ['Id', 'ReleasedAtUtc'],
    });
    if (rows.length !== left.length) return new NotFoundError();
    const earlier = rows.some((r) => r.ReleasedAtUtc);
    const message =
      blockIds.length > 1
        ? 'Some of these blocks were already released or have ended. Reload and try again.'
        : `This block ${earlier ? 'was already released' : 'has already ended'}.`;
    return new ConflictError(CODES.CONFLICT, message, {
      reason: earlier ? 'RELEASED' : 'ENDED',
      blockIds: left.slice(0, 100),
    });
  }

  async function release(ctx, screenId, blockId) {
    const { released } = await releaseBlocks(ctx, screenId, [blockId]);
    const [block] = released;
    return blockDto(block, block.Label);
  }

  /** A row of seats, a whole hall. */
  async function releaseMany(ctx, screenId, { blockIds }) {
    const { released, partners } = await releaseBlocks(ctx, screenId, blockIds);
    return { released: released.length + partners.length };
  }

  async function history(ctx, screenId, seatId, query) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      const seat = await m().Seat.findOne({
        where: withTenant(ctx, { Id: seatId, ScreenId: screenId }),
        attributes: ['Id', 'Label'],
      });
      if (!seat) throw new NotFoundError();
      // A49: keyset on (AtUtc, Id) DESC: a seek on IX_SeatStatusHistory_TenantId_SeatId_AtUtc at
      // any depth, and no COUNT. One extra row says whether there is a next page.
      const { cursor, pageSize } = query;
      // A block carried from an older layout has its history on the original (D92).
      const carried = await m().SeatBlock.findAll({
        where: withTenant(ctx, { SeatId: seatId, CarriedFromId: { [Op.ne]: null } }),
        attributes: ['CarriedFromId'],
      });
      const originals = carried.map((b) => Number(b.CarriedFromId));
      const where = originals.length
        ? { [Op.or]: [{ SeatId: seatId }, { SeatBlockId: { [Op.in]: originals } }] }
        : { SeatId: seatId };
      if (cursor)
        where[Op.and] = [
          { [Op.or]: [{ AtUtc: { [Op.lt]: cursor.at } }, { AtUtc: cursor.at, Id: { [Op.lt]: cursor.id } }] },
        ];
      const found = await m().SeatStatusHistory.findAll({
        where: withTenant(ctx, where),
        attributes: ['Id', 'SeatBlockId', 'OldStatus', 'NewStatus', 'Reason', 'Note', 'ByUserId', 'AtUtc'],
        order: [
          ['AtUtc', 'DESC'],
          ['Id', 'DESC'],
        ],
        limit: pageSize + 1,
      });
      const rows = found.slice(0, pageSize);
      const last = rows.at(-1);
      // The block's period: a scheduled block is recorded when it is made, not when it starts, and
      // one that ran out has no release row.
      const blockIds = [...new Set(rows.map((r) => r.SeatBlockId).filter(Boolean))];
      const periods = blockIds.length
        ? await m().SeatBlock.findAll({
            where: withTenant(ctx, { Id: { [Op.in]: blockIds } }),
            attributes: ['Id', 'FromUtc', 'ToUtc'],
          })
        : [];
      const periodOf = new Map(periods.map((b) => [Number(b.Id), b]));
      return {
        items: rows.map((r) => ({
          id: Number(r.Id),
          blockFromUtc: isoOrNull(periodOf.get(Number(r.SeatBlockId))?.FromUtc),
          blockToUtc: isoOrNull(periodOf.get(Number(r.SeatBlockId))?.ToUtc),
          seatId: Number(seatId),
          seatLabel: seat.Label,
          seatBlockId: r.SeatBlockId ? Number(r.SeatBlockId) : null,
          oldStatus: r.OldStatus,
          newStatus: r.NewStatus,
          reason: r.Reason || null,
          note: r.Note || null,
          byUserId: r.ByUserId || null,
          atUtc: isoOrNull(r.AtUtc),
        })),
        pageSize,
        nextCursor: found.length > pageSize ? encodeCursor({ at: last.AtUtc, id: last.Id }) : null,
      };
    });
  }

  return { list, create, release, releaseMany, history };
}

module.exports = {
  createSeatBlocks,
  RELEASE_BLOCKS_SQL,
  INSERT_BLOCKS_SQL,
  BLOCK_SEATS_SQL,
  BLOCK_CLASHES_SQL,
  LOCK_BLOCKED_SEATS_SQL,
  OTHER_LAYOUTS_SQL,
};
