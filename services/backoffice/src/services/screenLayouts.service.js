'use strict';
// Versioned seat layouts of a screen (docs/backoffice.md → Screens & seat layout, D42).
//   PUT    /screens/:id/layouts/draft            create (rowVersion null) or replace the draft
//   POST   /screens/:id/layouts/draft/publish    draft → published + current (compare-and-set)
//   DELETE /screens/:id/layouts/draft            discard the draft
//   GET    /screens/:id/layouts[/:layoutId]      versions; one version with its seat map
// Published versions are immutable (only the draft's seats are ever deleted or inserted). The
// draft's seats go in with ONE INSERT … SELECT FROM OPENJSON(:seats): a single parameter, so
// 1,000 seats stay far below SQL Server's 2,100-parameter cap, and the query count doesn't grow
// with the seat count. The seat map is read with ONE query that also applies the cinema scope.
const {
  withTransaction,
  withTenant,
  getModels,
  getSequelize,
  QueryTypes,
  Op,
  LOCK,
  UniqueConstraintError,
} = require('@cbp/db');
const { staleWrite, NotFoundError, ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { isoOrNull, businessDate } = require('@cbp/common/time');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const { LAYOUT_SORT } = require('../validators/screens.validators');
const { LAYOUT_STATUS } = require('@cbp/common/constants');
const { rowVersionOf } = require('../masters/createMasterService');
const { layoutProblems } = require('./layoutRules');

const LAYOUT_ATTRS = [
  'Id',
  'ScreenId',
  'Version',
  'Status',
  'IsCurrent',
  'GridRows',
  'GridCols',
  'SeatCount',
  'PublishedAtUtc',
  'EffectiveFromDate',
  'EffectiveToDate',
  'RowVersion',
  'CreatedAtUtc',
  'UpdatedAtUtc',
];

const INSERT_SEATS_SQL = `INSERT INTO dbo.Seat
  (TenantId, ScreenId, ScreenLayoutId, RowLabel, SeatNumber, Label, GridX, GridY, SeatCategoryId, SeatType, CoupleGroup)
SELECT :tenantId, :screenId, :layoutId, j.RowLabel, j.SeatNumber, j.Label, j.GridX, j.GridY, j.SeatCategoryId, j.SeatType, j.CoupleGroup
  FROM OPENJSON(:seats) WITH (
    RowLabel VARCHAR(3) '$.row',
    SeatNumber SMALLINT '$.number',
    Label VARCHAR(10) '$.label',
    GridX SMALLINT '$.x',
    GridY SMALLINT '$.y',
    SeatCategoryId INT '$.seatCategoryId',
    SeatType VARCHAR(12) '$.type',
    CoupleGroup SMALLINT '$.coupleGroup'
  ) AS j;`;

// One round trip: the version (scoped to the screen, the tenant and the caller's cinemas) and its
// seats. LEFT JOIN so a layout row always comes back; :wide = 1 for tenant-wide callers.
const SEAT_MAP_SQL = `SELECT l.Id, l.ScreenId, l.Version, l.Status, l.IsCurrent, l.GridRows, l.GridCols, l.SeatCount,
       l.PublishedAtUtc, l.EffectiveFromDate, l.EffectiveToDate, l.RowVersion, l.CreatedAtUtc, l.UpdatedAtUtc,
       s.Id AS SeatId, s.RowLabel, s.SeatNumber, s.Label, s.GridX, s.GridY, s.SeatCategoryId, s.SeatType, s.CoupleGroup
  FROM dbo.ScreenLayout l
  JOIN dbo.Screen sc ON sc.TenantId = l.TenantId AND sc.Id = l.ScreenId
  LEFT JOIN dbo.Seat s ON s.TenantId = l.TenantId AND s.ScreenLayoutId = l.Id
 WHERE l.TenantId = :tenantId AND l.ScreenId = :screenId AND l.Id = :layoutId
   AND (:wide = 1 OR sc.CinemaId IN (:cinemaIds))
 ORDER BY s.GridY, s.GridX;`;

/** DATE column → 'YYYY-MM-DD' (the driver may hand back a string or a Date). */
const isoDate = (d) => (d ? (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10)) : null);
/** 'YYYY-MM-DD' ± days, in calendar arithmetic (no time zone involved). */
const addDays = (iso, days) => {
  const [y, mo, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
};
// Furthest a version may be scheduled ahead, as for tax versions (D48).
const MAX_AHEAD_DAYS = 730;

// The screen's cinema-local business date today (cinema time zone and day start, D5/D32).
const TODAY_SQL = `SELECT tz.IanaName, c.BusinessDayStartHour
  FROM dbo.Screen sc
  JOIN dbo.Cinema c ON c.TenantId = sc.TenantId AND c.Id = sc.CinemaId
  JOIN dbo.TimeZone tz ON tz.Id = c.TimeZoneId
 WHERE sc.TenantId = :tenantId AND sc.Id = :screenId;`;

function layoutDto(r, seats) {
  return {
    id: r.Id,
    screenId: r.ScreenId,
    version: r.Version,
    status: r.Status,
    isCurrent: Boolean(r.IsCurrent),
    grid: { rows: r.GridRows, cols: r.GridCols },
    seatCount: r.SeatCount,
    publishedAtUtc: isoOrNull(r.PublishedAtUtc),
    effectiveFrom: isoDate(r.EffectiveFromDate),
    effectiveTo: isoDate(r.EffectiveToDate),
    rowVersion: rowVersionOf(r).toString('base64'),
    createdAtUtc: isoOrNull(r.CreatedAtUtc),
    updatedAtUtc: isoOrNull(r.UpdatedAtUtc),
    ...(seats ? { seats } : {}),
  };
}

/** @param {ReturnType<import('../masters/createMasterService').createMasterService>} screens */
function createScreenLayouts(screens) {
  const m = () => getModels();
  const plain = (row) => (typeof row.get === 'function' ? row.get({ plain: true }) : row);

  async function seatMap(ctx, screenId, layoutId) {
    const rows = await getSequelize().query(SEAT_MAP_SQL, {
      replacements: {
        tenantId: ctx.tenantId,
        screenId,
        layoutId,
        wide: ctx.cinemaIds === null ? 1 : 0,
        cinemaIds: ctx.cinemaIds && ctx.cinemaIds.length ? [...ctx.cinemaIds] : [-1],
      },
      type: QueryTypes.SELECT,
    });
    if (!rows.length) throw new NotFoundError();
    const seats = rows
      .filter((r) => r.SeatId !== null && r.SeatId !== undefined)
      .map((r) => ({
        id: Number(r.SeatId),
        row: r.RowLabel,
        number: r.SeatNumber,
        label: r.Label,
        x: r.GridX,
        y: r.GridY,
        seatCategoryId: r.SeatCategoryId,
        type: r.SeatType,
        coupleGroup: r.CoupleGroup === undefined ? null : r.CoupleGroup,
      }));
    return layoutDto(rows[0], seats);
  }

  const get = (ctx, screenId, layoutId) => withTransaction(ctx, () => seatMap(ctx, screenId, layoutId));

  async function list(ctx, screenId, query) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      const { rows, count } = await m().ScreenLayout.findAndCountAll({
        where: withTenant(ctx, { ScreenId: screenId }),
        attributes: LAYOUT_ATTRS,
        ...toFindOptions(query, LAYOUT_SORT),
      });
      return pageResult(
        rows.map((r) => layoutDto(plain(r))),
        count,
        query,
      );
    });
  }

  const draftOf = (ctx, screenId, lock = {}) =>
    m().ScreenLayout.findOne({
      where: withTenant(ctx, { ScreenId: screenId, Status: LAYOUT_STATUS.DRAFT }),
      attributes: LAYOUT_ATTRS,
      ...lock,
    });

  /** Categories: active, this tenant, read with LOCK.HOLD (deactivation waits, D40). */
  async function assertCategories(ctx, seats) {
    const ids = [...new Set(seats.map((s) => s.seatCategoryId))];
    const rows = await m().SeatCategory.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: ids }, IsActive: true }),
      attributes: ['Id'],
      ...LOCK.HOLD,
    });
    const ok = new Set(rows.map((r) => r.Id));
    const details = [];
    seats.forEach((s, i) => {
      if (!ok.has(s.seatCategoryId) && details.length < 100)
        details.push({
          path: `body.seats.${i}.seatCategoryId`,
          message: 'does not exist or is inactive',
          type: 'ref.invalid',
        });
    });
    if (details.length) throw new ValidationError('Request validation failed.', details);
  }

  async function saveDraft(ctx, screenId, { rowVersion, grid, seats }) {
    const problems = layoutProblems(grid, seats);
    if (problems.length) throw new ValidationError('Request validation failed.', problems);
    try {
      return await withTransaction(ctx, async () => {
        await screens.findById(ctx, screenId, ['Id']);
        await assertCategories(ctx, seats);
        const existing = await draftOf(ctx, screenId, LOCK.UPDATE);
        let layoutId;
        let action;
        if (rowVersion === null) {
          if (existing) throw staleWrite(); // someone else started a draft: reload it
          const last = await m().ScreenLayout.findOne({
            where: withTenant(ctx, { ScreenId: screenId }),
            attributes: ['Version'],
            order: [['Version', 'DESC']],
          });
          const values = {
            TenantId: ctx.tenantId,
            ScreenId: screenId,
            Version: last ? last.Version + 1 : 1,
            Status: LAYOUT_STATUS.DRAFT,
            IsCurrent: false,
            GridRows: grid.rows,
            GridCols: grid.cols,
            SeatCount: seats.length,
            CreatedBy: ctx.userId,
            UpdatedBy: ctx.userId,
          };
          layoutId = (await m().ScreenLayout.create(values, { fields: Object.keys(values) })).Id;
          action = 'LAYOUT_DRAFT_CREATED';
        } else {
          if (!existing) throw new NotFoundError();
          const [n] = await m().ScreenLayout.update(
            { GridRows: grid.rows, GridCols: grid.cols, SeatCount: seats.length, UpdatedBy: ctx.userId },
            {
              where: withTenant(ctx, {
                Id: existing.Id,
                Status: LAYOUT_STATUS.DRAFT,
                RowVersion: Buffer.from(rowVersion, 'base64'),
              }),
              fields: ['GridRows', 'GridCols', 'SeatCount', 'UpdatedBy', 'UpdatedAtUtc'],
            },
          );
          if (n !== 1) throw staleWrite();
          layoutId = existing.Id;
          await m().Seat.destroy({ where: withTenant(ctx, { ScreenLayoutId: layoutId }) });
          action = 'LAYOUT_DRAFT_SAVED';
        }
        await getSequelize().query(INSERT_SEATS_SQL, {
          replacements: {
            tenantId: ctx.tenantId,
            screenId,
            layoutId,
            seats: JSON.stringify(seats),
          },
          type: QueryTypes.INSERT,
        });
        const dto = await seatMap(ctx, screenId, layoutId);
        await audit(ctx, {
          action,
          entity: 'ScreenLayout',
          entityId: layoutId,
          after: { screenId, version: dto.version, grid, seatCount: seats.length },
        });
        return dto;
      });
    } catch (err) {
      // Two "new draft" saves at once: the filtered unique index lets one through.
      if (err instanceof UniqueConstraintError) throw staleWrite();
      throw err;
    }
  }

  /** Today's business date at the screen's cinema. */
  async function cinemaToday(ctx, screenId) {
    const [row] = await getSequelize().query(TODAY_SQL, {
      replacements: { tenantId: ctx.tenantId, screenId },
      type: QueryTypes.SELECT,
    });
    if (!row) throw new NotFoundError();
    return businessDate(new Date(), row.IanaName, row.BusinessDayStartHour);
  }

  /**
   * The new version's first business date (scope v2: versions have start and end dates, so a
   * layout can change in future without touching past shows). Default today; never in the past,
   * at most MAX_AHEAD_DAYS ahead, and not before the latest published version's start. That
   * version then ends the day before, or, published again on its own start date, ends that same
   * day: where ranges overlap, the higher version wins (show creation picks it).
   */
  function effectiveProblem(from, today, latest) {
    const at = (message, type) =>
      new ValidationError('Request validation failed.', [{ path: 'body.effectiveFrom', message, type }]);
    if (from < today)
      return at(`must be on or after the cinema's business date today (${today})`, 'date.min');
    if (from > addDays(today, MAX_AHEAD_DAYS)) return at('must be at most two years ahead', 'date.max');
    const latestFrom = latest && isoDate(latest.EffectiveFromDate);
    if (latestFrom && from < latestFrom)
      return at(`must be on or after the current version's start (${latestFrom})`, 'date.min');
    return null;
  }

  async function publish(ctx, screenId, { rowVersion, effectiveFrom }) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      const draft = await draftOf(ctx, screenId);
      if (!draft) throw new NotFoundError();
      if (!Buffer.from(rowVersion, 'base64').equals(rowVersionOf(plain(draft)))) throw staleWrite();
      const today = await cinemaToday(ctx, screenId);
      const from = effectiveFrom || today;
      // Update lock: a concurrent publish waits here and then sees this one's version.
      const latest = await m().ScreenLayout.findOne({
        where: withTenant(ctx, { ScreenId: screenId, IsCurrent: true }),
        attributes: ['Id', 'EffectiveFromDate'],
        ...LOCK.UPDATE,
      });
      const latestFrom = latest && isoDate(latest.EffectiveFromDate);
      const problem = effectiveProblem(from, today, latest);
      if (problem) throw problem;
      // Old current off first (filtered unique index), then the draft on, compare-and-set; a
      // lost race rolls both back.
      await m().ScreenLayout.update(
        {
          IsCurrent: false,
          EffectiveToDate: latestFrom && from > latestFrom ? addDays(from, -1) : latestFrom,
          UpdatedBy: ctx.userId,
        },
        {
          where: withTenant(ctx, { ScreenId: screenId, IsCurrent: true }),
          fields: ['IsCurrent', 'EffectiveToDate', 'UpdatedBy', 'UpdatedAtUtc'],
        },
      );
      const [n] = await m().ScreenLayout.update(
        {
          Status: LAYOUT_STATUS.PUBLISHED,
          IsCurrent: true,
          PublishedAtUtc: new Date(),
          PublishedBy: ctx.userId,
          EffectiveFromDate: from,
          UpdatedBy: ctx.userId,
        },
        {
          where: withTenant(ctx, {
            Id: draft.Id,
            Status: LAYOUT_STATUS.DRAFT,
            RowVersion: Buffer.from(rowVersion, 'base64'),
          }),
          fields: [
            'Status',
            'IsCurrent',
            'PublishedAtUtc',
            'PublishedBy',
            'EffectiveFromDate',
            'UpdatedBy',
            'UpdatedAtUtc',
          ],
        },
      );
      if (n !== 1) throw staleWrite();
      // Seat blocks point at the old layout's seats: refuse while any is active (release, publish,
      // block again). The old current row is X-locked above, and seat-block create reads it
      // with HOLDLOCK, so a block can't slip in against the old layout meanwhile; a locking read
      // here also sees blocks committed just before.
      const now = new Date();
      const active = await m().SeatBlock.findAll({
        where: withTenant(ctx, {
          ScreenId: screenId,
          ReleasedAtUtc: null,
          [Op.or]: [{ ToUtc: null }, { ToUtc: { [Op.gt]: now } }],
        }),
        attributes: ['SeatId'],
        // A53: enough to name the seats in the 409; the count of blocks doesn't change the answer.
        limit: 100,
        ...LOCK.COMMITTED,
      });
      if (active.length) {
        const seats = await m().Seat.findAll({
          where: withTenant(ctx, { Id: { [Op.in]: [...new Set(active.map((b) => b.SeatId))] } }),
          attributes: ['Label'],
        });
        throw new ConflictError(
          CODES.CONFLICT,
          'Release the active seat blocks of this screen before publishing a new layout.',
          { reason: 'ACTIVE_BLOCKS', seats: seats.map((x) => x.Label).sort() },
        );
      }
      // Capacity follows the current layout (read-only on the screen).
      await m().Screen.update(
        { Capacity: draft.SeatCount, UpdatedBy: ctx.userId },
        { where: withTenant(ctx, { Id: screenId }), fields: ['Capacity', 'UpdatedBy', 'UpdatedAtUtc'] },
      );
      await audit(ctx, {
        action: 'LAYOUT_PUBLISHED',
        entity: 'ScreenLayout',
        entityId: draft.Id,
        after: { screenId, version: draft.Version, seatCount: draft.SeatCount, effectiveFrom: from },
      });
      // TODO(show creation; roadmap + test.todo in screens.routes.test.js): a show uses the version
      // whose [effectiveFrom, effectiveTo] holds its business date (booking-engine.md).
      return seatMap(ctx, screenId, draft.Id);
    });
  }

  async function discard(ctx, screenId, { rowVersion }) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      // Layout row first, then its seats: the order every layout write follows, so a discard
      // racing a save or a publish can't deadlock (R8, A6.11). saveDraft and discard read the
      // draft with LOCK.UPDATE; publish reads it plainly but its first statements are UPDATEs that
      // X-lock the layout rows, and its only seat read (the labels for ACTIVE_BLOCKS) is a plain
      // snapshot read that takes no lock, so it never holds a seat while waiting on a layout.
      const draft = await draftOf(ctx, screenId, LOCK.UPDATE);
      if (!draft) throw new NotFoundError();
      if (!Buffer.from(rowVersion, 'base64').equals(rowVersionOf(plain(draft)))) throw staleWrite();
      await m().Seat.destroy({ where: withTenant(ctx, { ScreenLayoutId: draft.Id }) });
      const n = await m().ScreenLayout.destroy({
        where: withTenant(ctx, {
          Id: draft.Id,
          Status: LAYOUT_STATUS.DRAFT,
          RowVersion: Buffer.from(rowVersion, 'base64'),
        }),
      });
      if (n !== 1) throw staleWrite();
      await audit(ctx, {
        action: 'LAYOUT_DRAFT_DISCARDED',
        entity: 'ScreenLayout',
        entityId: draft.Id,
        before: { screenId, version: draft.Version },
      });
    });
  }

  return { list, get, saveDraft, publish, discard, seatMap };
}

module.exports = {
  TODAY_SQL,
  createScreenLayouts,
  INSERT_SEATS_SQL,
  SEAT_MAP_SQL,
  layoutDto,
};
