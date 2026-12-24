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
// Week 4 (ShowSeat, D90, D97): a block is refused while bookings exist in its range (listing them),
// and blocks are kept on ShowSeat beside the sale state (SeatBlockId, BlockReason), never as a sale
// status: a hold, a booking and a block each change only their own columns. The table doesn't exist
// yet; see the TODOs below and the test.todos in screens.routes.test.js.
const { withTransaction, withTenant, getModels, getSequelize, QueryTypes, Op, LOCK } = require('@cbp/db');
const { isoOrNull } = require('@cbp/common/time');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult, encodeCursor } = require('@cbp/common/pagination');
const { BLOCK_SORT } = require('../validators/screens.validators');
const { NotFoundError, ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { clockOfScreen } = require('./cinemaClock');
const { lockScreen } = require('./screenLock');
const { versionsInUse } = require('./layoutVersions');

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
];

// A53: up to 1000 seat ids go in as ONE JSON parameter (OPENJSON), not an IN list of up to 1000
// parameters: one cached plan whatever the count, and far from the 2100-parameter limit.
// Seats of the versions in use or scheduled (layoutVersions.js; D87: the latest published version may
// start in the future, while today's shows use the one before it).
// UPDLOCK on the seats serialises blocks of the same seats.
const BLOCK_SEATS_SQL = `SELECT s.Id, s.Label, s.ScreenLayoutId FROM dbo.Seat s WITH (UPDLOCK, ROWLOCK)
WHERE s.TenantId = :tenantId AND s.ScreenId = :screenId
  AND s.ScreenLayoutId IN (SELECT CAST([value] AS INT) FROM OPENJSON(:layoutIds))
  AND s.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(:seatIds));`;

// Overlap with an unreleased block of the SAME reason (S9): a house or VIP seat can break, and must
// be blockable as BROKEN, or releasing the house seats would put it on sale.
// existing.From < new.To AND (existing.To IS NULL OR existing.To > new.From).
const BLOCK_CLASHES_SQL = `SELECT b.Id, b.SeatId FROM dbo.SeatBlock b
WHERE b.TenantId = :tenantId AND b.ScreenId = :screenId AND b.ReleasedAtUtc IS NULL AND b.Reason = :reason
  AND b.SeatId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(:seatIds))
  AND (b.ToUtc IS NULL OR b.ToUtc > :fromUtc)
  AND (:toUtc IS NULL OR b.FromUtc < :toUtc);`;

const INSERT_BLOCKS_SQL = `DECLARE @ins TABLE (Id BIGINT NOT NULL, SeatId BIGINT NOT NULL);
INSERT INTO dbo.SeatBlock (TenantId, ScreenId, SeatId, Reason, FromUtc, ToUtc, Note, CreatedBy)
OUTPUT INSERTED.Id, INSERTED.SeatId INTO @ins
SELECT :tenantId, :screenId, j.SeatId, :reason, :fromUtc, :toUtc, :note, :userId
  FROM OPENJSON(:seatIds) WITH (SeatId BIGINT '$') AS j;
INSERT INTO dbo.SeatStatusHistory (TenantId, ScreenId, SeatId, SeatBlockId, OldStatus, NewStatus, Reason, Note, ByUserId)
SELECT :tenantId, :screenId, i.SeatId, i.Id,
       CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatBlock o WHERE o.TenantId = :tenantId AND o.ScreenId = :screenId
              AND o.SeatId = i.SeatId AND o.Id <> i.Id AND o.ReleasedAtUtc IS NULL
              AND (o.ToUtc IS NULL OR (o.ToUtc > :fromUtc AND o.ToUtc > SYSUTCDATETIME()))
              AND (:toUtc IS NULL OR o.FromUtc < :toUtc))
            THEN 'BLOCKED' ELSE 'AVAILABLE' END,
       'BLOCKED', :reason, :note, :userId FROM @ins AS i;
SELECT Id, SeatId FROM @ins ORDER BY SeatId;`;

// Releases of different blocks of one seat, and a new block on it, go one after the other, on the same
// row lock as BLOCK_SEATS_SQL. Otherwise two releases at once each see the other block still there.
const LOCK_BLOCKED_SEATS_SQL = `SELECT s.Id FROM dbo.Seat s WITH (UPDLOCK, ROWLOCK)
 WHERE s.TenantId = :tenantId AND s.ScreenId = :screenId AND s.Id IN (
   SELECT b.SeatId FROM dbo.SeatBlock b WHERE b.TenantId = :tenantId AND b.ScreenId = :screenId
      AND b.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(:blockIds)))
 ORDER BY s.Id;`;

// Compare-and-set: only an unreleased block that has not ended, by the database's clock in the same
// UPDATE (A40). The history rows go in with it: S9: a seat can be under blocks of different reasons,
// and stays BLOCKED for as long as another unreleased one covers any of the same time.
const RELEASE_BLOCKS_SQL = `DECLARE @done TABLE (Id BIGINT NOT NULL, SeatId BIGINT NOT NULL, Reason VARCHAR(20) NOT NULL);
UPDATE b SET ReleasedAtUtc = SYSUTCDATETIME(), ReleasedBy = :userId
OUTPUT INSERTED.Id, INSERTED.SeatId, INSERTED.Reason INTO @done
  FROM dbo.SeatBlock b
 WHERE b.TenantId = :tenantId AND b.ScreenId = :screenId AND b.ReleasedAtUtc IS NULL
   AND (b.ToUtc IS NULL OR b.ToUtc > SYSUTCDATETIME())
   AND b.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(:blockIds));
INSERT INTO dbo.SeatStatusHistory (TenantId, ScreenId, SeatId, SeatBlockId, OldStatus, NewStatus, Reason, ByUserId)
SELECT :tenantId, :screenId, d.SeatId, d.Id, 'BLOCKED',
       CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatBlock o JOIN dbo.SeatBlock b ON b.TenantId = o.TenantId AND b.Id = d.Id
             WHERE o.TenantId = :tenantId AND o.ScreenId = :screenId AND o.SeatId = d.SeatId AND o.Id <> d.Id
               AND o.ReleasedAtUtc IS NULL AND (o.ToUtc IS NULL OR o.ToUtc > SYSUTCDATETIME())
               AND (o.ToUtc IS NULL OR o.ToUtc > b.FromUtc) AND (b.ToUtc IS NULL OR o.FromUtc < b.ToUtc))
            THEN 'BLOCKED' ELSE 'AVAILABLE' END,
       d.Reason, :userId FROM @done AS d;
SELECT b.Id, b.ScreenId, b.SeatId, b.Reason, b.FromUtc, b.ToUtc, b.Note, b.ReleasedAtUtc, b.CreatedAtUtc, s.Label
  FROM @done AS d
  JOIN dbo.SeatBlock b ON b.TenantId = :tenantId AND b.Id = d.Id
  JOIN dbo.Seat s ON s.TenantId = b.TenantId AND s.Id = b.SeatId
 ORDER BY s.Label, b.Id;`;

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
    return withTransaction(ctx, async () => {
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
      const seatIdsJson = JSON.stringify(input.seatIds);
      const seats = await getSequelize().query(BLOCK_SEATS_SQL, {
        replacements: {
          tenantId: ctx.tenantId,
          screenId,
          layoutIds: JSON.stringify(versions.map((v) => v.id)),
          seatIds: seatIdsJson,
        },
        type: QueryTypes.SELECT,
      });
      const found = new Map(seats.map((s) => [Number(s.Id), s.Label]));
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
      // The same rule as publishing over a block: it may not run on after its layout ends.
      const seatLayouts = new Set(seats.map((s) => s.ScreenLayoutId));
      const picked = versions.filter((v) => seatLayouts.has(v.id));
      const lastDate = picked
        .map((v) => v.to)
        .filter(Boolean)
        .sort()[0];
      if (lastDate && (!toUtc || clock.dateOf(new Date(toUtc.getTime() - 1)) > lastDate))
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
      if (firstDate && toUtc && clock.dateOf(new Date(toUtc.getTime() - 1)) < firstDate)
        throw new ValidationError('Request validation failed.', [
          {
            path: 'body.toUtc',
            message: `must reach this layout's first day, ${firstDate}; block the seats of the layout in use before it separately`,
            type: 'date.min',
          },
        ]);

      const clashes = await getSequelize().query(BLOCK_CLASHES_SQL, {
        replacements: {
          tenantId: ctx.tenantId,
          screenId,
          seatIds: seatIdsJson,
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

      // TODO(Week 4, Show/ShowSeat, D90): refuse with 409 listing the bookings when a booked ShowSeat
      // of this screen falls in [fromUtc, toUtc); then set SeatBlockId and BlockReason on the ShowSeat
      // rows of the open shows in that range, in one UPDATE that leaves the sale status alone.
      const created = await getSequelize().query(INSERT_BLOCKS_SQL, {
        replacements: {
          tenantId: ctx.tenantId,
          screenId,
          seatIds: JSON.stringify(input.seatIds),
          reason: input.reason,
          fromUtc,
          toUtc,
          note: input.note,
          userId: ctx.userId,
        },
        type: QueryTypes.SELECT,
      });
      await audit(ctx, {
        action: 'SEATS_BLOCKED',
        entity: 'Screen',
        entityId: screenId,
        after: {
          reason: input.reason,
          fromUtc: fromUtc.toISOString(),
          toUtc: toUtc ? toUtc.toISOString() : null,
          seats: input.seatIds.map((id) => found.get(id)),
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
      };
    });
  }

  /**
   * Release blocks of a screen, all of them or none (D87). One block and many go through here, so
   * both answer and audit the same. 404 when any is unknown; otherwise 409 naming the ones that
   * weren't released: RELEASED when any was released before, ENDED when they only ran out.
   */
  async function releaseBlocks(ctx, screenId, blockIds) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      await lockScreen(ctx, screenId);
      const ids = JSON.stringify(blockIds);
      await getSequelize().query(LOCK_BLOCKED_SEATS_SQL, {
        replacements: { tenantId: ctx.tenantId, screenId, blockIds: ids },
        type: QueryTypes.SELECT,
      });
      const released = await getSequelize().query(RELEASE_BLOCKS_SQL, {
        replacements: { tenantId: ctx.tenantId, screenId, blockIds: ids, userId: ctx.userId },
        type: QueryTypes.SELECT,
      });
      if (released.length !== blockIds.length) throw await notReleased(ctx, screenId, blockIds, released);
      // TODO(Week 4, ShowSeat, D90, D97): release each block's unreleased copies and original with it
      // (CarriedFromId), then for the open shows they covered store the next block covering the show,
      // or none, in SeatBlockId and BlockReason, in one UPDATE that leaves the sale status alone.
      await audit(ctx, {
        action: 'SEATS_UNBLOCKED',
        entity: 'Screen',
        entityId: screenId,
        before: {
          blocks: released.map((b) => ({
            id: Number(b.Id),
            seat: b.Label,
            reason: b.Reason,
            fromUtc: isoOrNull(b.FromUtc),
            toUtc: isoOrNull(b.ToUtc),
          })),
        },
      });
      return released;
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
    const [block] = await releaseBlocks(ctx, screenId, [blockId]);
    return blockDto(block, block.Label);
  }

  /** A row of seats, a whole hall. */
  async function releaseMany(ctx, screenId, { blockIds }) {
    return { released: (await releaseBlocks(ctx, screenId, blockIds)).length };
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
      const where = { SeatId: seatId };
      if (cursor)
        where[Op.or] = [{ AtUtc: { [Op.lt]: cursor.at } }, { AtUtc: cursor.at, Id: { [Op.lt]: cursor.id } }];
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
};
