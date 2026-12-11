'use strict';
// Seat blocks (BROKEN / HOUSE / VIP) and seat status history (docs/backoffice.md → Screens &
// seat layout; mockup ScreenCategory_Layout 9–10, D42).
//   GET  /screens/:id/seat-blocks                 paginated, filter active / seatId
//   POST /screens/:id/seat-blocks                 block 1..1000 seats of the CURRENT layout
//   POST /screens/:id/seat-blocks/:blockId/release
//   GET  /screens/:id/seats/:seatId/history       paginated SeatStatusHistory
// Every block and release writes SeatStatusHistory in the same transaction. Blocks for many
// seats are inserted with one statement (OPENJSON) that also writes their history rows.
// The seats are read with LOCK.UPDATE, so two overlapping blocks of the same seat can't both
// pass the overlap check.
//
// Week 4 (ShowSeat): backoffice.md also asks to refuse a block while bookings exist in its range
// (listing them) and to flip affected future ShowSeat rows AVAILABLE → BLOCKED in one UPDATE.
// Neither table exists yet; see the TODOs below and the test.todos in screens.routes.test.js.
const { withTransaction, withTenant, getModels, getSequelize, QueryTypes, Op, LOCK } = require('@cbp/db');
const { isoOrNull } = require('@cbp/common/time');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult, encodeCursor } = require('@cbp/common/pagination');
const { BLOCK_SORT } = require('../validators/screens.validators');
const { SEAT_STATUS } = require('@cbp/common/constants');
const { NotFoundError, ValidationError, ConflictError, CODES } = require('@cbp/common/errors');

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
// Seats of the current layout only; UPDLOCK serialises blocks of the same seats.
const BLOCK_SEATS_SQL = `SELECT s.Id, s.Label FROM dbo.Seat s WITH (UPDLOCK, ROWLOCK)
WHERE s.TenantId = :tenantId AND s.ScreenId = :screenId AND s.ScreenLayoutId = :layoutId
  AND s.Id IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(:seatIds));`;

// Overlap with an unreleased block: existing.From < new.To AND (existing.To IS NULL OR existing.To > new.From).
const BLOCK_CLASHES_SQL = `SELECT b.Id, b.SeatId FROM dbo.SeatBlock b
WHERE b.TenantId = :tenantId AND b.ScreenId = :screenId AND b.ReleasedAtUtc IS NULL
  AND b.SeatId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(:seatIds))
  AND (b.ToUtc IS NULL OR b.ToUtc > :fromUtc)
  AND (:toUtc IS NULL OR b.FromUtc < :toUtc);`;

const INSERT_BLOCKS_SQL = `DECLARE @ins TABLE (Id BIGINT NOT NULL, SeatId BIGINT NOT NULL);
INSERT INTO dbo.SeatBlock (TenantId, ScreenId, SeatId, Reason, FromUtc, ToUtc, Note, CreatedBy)
OUTPUT INSERTED.Id, INSERTED.SeatId INTO @ins
SELECT :tenantId, :screenId, j.SeatId, :reason, :fromUtc, :toUtc, :note, :userId
  FROM OPENJSON(:seatIds) WITH (SeatId BIGINT '$') AS j;
INSERT INTO dbo.SeatStatusHistory (TenantId, ScreenId, SeatId, SeatBlockId, OldStatus, NewStatus, Reason, Note, ByUserId)
SELECT :tenantId, :screenId, i.SeatId, i.Id, 'AVAILABLE', 'BLOCKED', :reason, :note, :userId FROM @ins AS i;
SELECT Id, SeatId FROM @ins ORDER BY SeatId;`;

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

/** @param {ReturnType<import('../masters/createMasterService').createMasterService>} screens */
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
      // HOLDLOCK: a concurrent publish (which X-locks this row) waits for us, then sees our block.
      const current = await m().ScreenLayout.findOne({
        where: withTenant(ctx, { ScreenId: screenId, IsCurrent: true }),
        attributes: ['Id'],
        ...LOCK.HOLD,
      });
      if (!current)
        throw new ConflictError(CODES.CONFLICT, 'Publish a seat layout for this screen first.', {
          reason: 'NO_LAYOUT',
        });
      const seatIdsJson = JSON.stringify(input.seatIds);
      const seats = await getSequelize().query(BLOCK_SEATS_SQL, {
        replacements: { tenantId: ctx.tenantId, screenId, layoutId: current.Id, seatIds: seatIdsJson },
        type: QueryTypes.SELECT,
      });
      const found = new Map(seats.map((s) => [Number(s.Id), s.Label]));
      const missing = input.seatIds
        .map((id, i) => [id, i])
        .filter(([id]) => !found.has(id))
        .slice(0, 100)
        .map(([, i]) => ({
          path: `body.seatIds.${i}`,
          message: "is not a seat of this screen's current layout",
          type: 'ref.invalid',
        }));
      if (missing.length) throw new ValidationError('Request validation failed.', missing);

      const clashes = await getSequelize().query(BLOCK_CLASHES_SQL, {
        replacements: {
          tenantId: ctx.tenantId,
          screenId,
          seatIds: seatIdsJson,
          fromUtc,
          toUtc: toUtc || null,
        },
        type: QueryTypes.SELECT,
      });
      if (clashes.length)
        throw new ConflictError(CODES.CONFLICT, 'Some seats are already blocked in this period.', {
          reason: 'OVERLAP',
          seats: [...new Set(clashes.map((c) => found.get(Number(c.SeatId))))].sort(),
        });

      // TODO(Week 4, Show/ShowSeat): refuse with 409 listing the bookings when a booked ShowSeat
      // of this screen falls in [fromUtc, toUtc); then flip affected future ShowSeat rows
      // AVAILABLE → BLOCKED in one UPDATE (backoffice.md → seat blocks).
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

  async function release(ctx, screenId, blockId) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      const block = await m().SeatBlock.findOne({
        where: withTenant(ctx, { Id: blockId, ScreenId: screenId }),
        attributes: BLOCK_ATTRS,
      });
      if (!block) throw new NotFoundError();
      const now = new Date();
      // Compare-and-set: only an unreleased block that has not ended is released, once. The end
      // is checked in the same UPDATE, so a block ending between the read and here stays (A40).
      const [n] = await m().SeatBlock.update(
        { ReleasedAtUtc: now, ReleasedBy: ctx.userId },
        {
          where: withTenant(ctx, {
            Id: blockId,
            ScreenId: screenId,
            ReleasedAtUtc: null,
            [Op.or]: [{ ToUtc: null }, { ToUtc: { [Op.gt]: now } }],
          }),
          fields: ['ReleasedAtUtc', 'ReleasedBy'],
        },
      );
      if (n !== 1) {
        const after = await m().SeatBlock.findOne({
          where: withTenant(ctx, { Id: blockId }),
          attributes: ['ReleasedAtUtc'],
        });
        if (after && after.ReleasedAtUtc)
          throw new ConflictError(CODES.CONFLICT, 'This block was already released.', { reason: 'RELEASED' });
        throw new ConflictError(CODES.CONFLICT, 'This block has already ended.', { reason: 'ENDED' });
      }
      await m().SeatStatusHistory.create(
        {
          TenantId: ctx.tenantId,
          ScreenId: screenId,
          SeatId: block.SeatId,
          SeatBlockId: blockId,
          OldStatus: SEAT_STATUS.BLOCKED,
          NewStatus: SEAT_STATUS.AVAILABLE,
          Reason: block.Reason,
          ByUserId: ctx.userId,
          AtUtc: now,
        },
        {
          fields: [
            'TenantId',
            'ScreenId',
            'SeatId',
            'SeatBlockId',
            'OldStatus',
            'NewStatus',
            'Reason',
            'ByUserId',
            'AtUtc',
          ],
        },
      );
      // TODO(Week 4, ShowSeat; roadmap + test.todo in screens.routes.test.js): BLOCKED → AVAILABLE
      // for future shows this block covered.
      const labels = await labelsOf(ctx, [Number(block.SeatId)]);
      await audit(ctx, {
        action: 'SEAT_UNBLOCKED',
        entity: 'SeatBlock',
        entityId: blockId,
        before: {
          screenId,
          seat: labels.get(Number(block.SeatId)) || null,
          reason: block.Reason,
          fromUtc: isoOrNull(block.FromUtc),
          toUtc: isoOrNull(block.ToUtc),
        },
        after: { releasedAtUtc: now.toISOString() },
      });
      return blockDto(
        { ...block.get({ plain: true }), ReleasedAtUtc: now },
        labels.get(Number(block.SeatId)),
      );
    });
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
      return {
        items: rows.map((r) => ({
          id: Number(r.Id),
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

  return { list, create, release, history };
}

module.exports = { createSeatBlocks, INSERT_BLOCKS_SQL, BLOCK_SEATS_SQL, BLOCK_CLASHES_SQL };
