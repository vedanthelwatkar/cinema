'use strict';
// Versioned seat layouts of a screen (docs/backoffice.md → Screens & seat layout, D42).
//   PUT    /screens/:id/layouts/draft            create (rowVersion null) or replace the draft
//   POST   /screens/:id/layouts/draft/publish    draft → published + current (compare-and-set)
//   DELETE /screens/:id/layouts/draft            discard the draft
//   POST   /screens/:id/layouts/:layoutId/unschedule  not yet effective → back to draft (D87)
//   GET    /screens/:id/layouts[/:layoutId]      versions; one version with its seat map
// Published versions are immutable (only the draft's seats are ever deleted or inserted). The
// draft's seats go in with ONE INSERT … SELECT FROM OPENJSON($seats): a single bound parameter
// (`replacements` would write the whole list into the SQL text: a new plan for every save), so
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
const { isoOrNull, isoDay, addDays } = require('@cbp/common/time');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const { LAYOUT_SORT } = require('../validators/screens.validators');
const { LAYOUT_STATUS } = require('@cbp/common/constants');
const { rowVersionOf, rowVersionB64 } = require('../masters/createMasterService');
const { layoutProblems } = require('./layoutRules');
const { clockOfScreen } = require('./cinemaClock');
const { lockScreen } = require('./screenLock');
const { versionsInUse } = require('./layoutVersions');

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
SELECT $tenantId, $screenId, $layoutId, j.RowLabel, j.SeatNumber, j.Label, j.GridX, j.GridY, j.SeatCategoryId, j.SeatType, j.CoupleGroup
  FROM OPENJSON($seats) WITH (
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

/** 'YYYY-MM-DD' ± days, in calendar arithmetic (no time zone involved). */
// Furthest a version may be scheduled ahead, as for tax versions (D48).
const MAX_AHEAD_DAYS = 730;

// Publishing carries the blocks of the version it replaces to the same labels of the new one (D92).
// First what stands in the way: blocked labels the new version doesn't have, and blocked seats or seats
// named in a SeatChannelRule that are at another place in it.
const CARRY_PROBLEMS_SQL = `SELECT o.Label, o.GridX AS FromX, o.GridY AS FromY, n.GridX AS ToX, n.GridY AS ToY
  FROM dbo.Seat o
  LEFT JOIN dbo.Seat n ON n.TenantId = o.TenantId AND n.ScreenLayoutId = :newLayoutId AND n.Label = o.Label
 CROSS APPLY (SELECT CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatBlock b
         WHERE b.TenantId = o.TenantId AND b.ScreenId = o.ScreenId AND b.SeatId = o.Id AND b.ReleasedAtUtc IS NULL
           AND (b.ToUtc IS NULL OR (b.ToUtc > :startsAtUtc AND b.ToUtc > SYSUTCDATETIME()))) THEN 1 ELSE 0 END AS Blocked) AS w
 WHERE o.TenantId = :tenantId AND o.ScreenId = :screenId AND o.ScreenLayoutId = :oldLayoutId
   AND ((n.Id IS NULL AND w.Blocked = 1)
     OR ((n.GridX <> o.GridX OR n.GridY <> o.GridY) AND (w.Blocked = 1 OR EXISTS (SELECT 1 FROM dbo.SeatChannelRule r
           WHERE r.TenantId = o.TenantId AND r.ScreenId = o.ScreenId AND r.SeatLabel = o.Label))))
 ORDER BY o.GridY, o.GridX;`;

// The copies start at the later of the block's own start and the new version's. CarriedFromId is always
// the first original. They write no SeatStatusHistory: it could never be removed when the version is taken back.
const CARRY_BLOCKS_SQL = `INSERT INTO dbo.SeatBlock (TenantId, ScreenId, SeatId, Reason, FromUtc, ToUtc, Note, CreatedBy, CarriedFromId)
SELECT b.TenantId, b.ScreenId, n.Id, b.Reason, CASE WHEN b.FromUtc > :startsAtUtc THEN b.FromUtc ELSE :startsAtUtc END,
       b.ToUtc, b.Note, :userId, ISNULL(b.CarriedFromId, b.Id)
  FROM dbo.Seat o
  JOIN dbo.SeatBlock b ON b.TenantId = o.TenantId AND b.ScreenId = o.ScreenId AND b.SeatId = o.Id
  JOIN dbo.Seat n ON n.TenantId = o.TenantId AND n.ScreenLayoutId = :newLayoutId AND n.Label = o.Label
 WHERE o.TenantId = :tenantId AND o.ScreenId = :screenId AND o.ScreenLayoutId = :oldLayoutId AND b.ReleasedAtUtc IS NULL
   AND (b.ToUtc IS NULL OR (b.ToUtc > :startsAtUtc AND b.ToUtc > SYSUTCDATETIME()));
SELECT @@ROWCOUNT AS carried;`;

// A pair is blocked whole (D122), but a chair that was single, or in another pair, can bring its block to one half
// only. Answers the halves without the block the other one has.
const COUPLE_HALVES_SQL = `SELECT n.Label
  FROM dbo.Seat n
  JOIN dbo.Seat p ON p.TenantId = n.TenantId AND p.ScreenLayoutId = n.ScreenLayoutId AND p.CoupleGroup = n.CoupleGroup AND p.Id <> n.Id
 WHERE n.TenantId = :tenantId AND n.ScreenId = :screenId AND n.ScreenLayoutId = :newLayoutId
   AND EXISTS (SELECT 1 FROM dbo.SeatBlock b
         WHERE b.TenantId = p.TenantId AND b.ScreenId = p.ScreenId AND b.SeatId = p.Id AND b.ReleasedAtUtc IS NULL
           AND NOT EXISTS (SELECT 1 FROM dbo.SeatBlock x
                 WHERE x.TenantId = n.TenantId AND x.ScreenId = n.ScreenId AND x.SeatId = n.Id AND x.ReleasedAtUtc IS NULL
                   AND x.Reason = b.Reason AND x.FromUtc = b.FromUtc AND (x.ToUtc = b.ToUtc OR (x.ToUtc IS NULL AND b.ToUtc IS NULL))))
 ORDER BY n.GridY, n.GridX;`;

// Copies of this version's own seats; the originals carry on. Released copies too: nothing else names them.
const DELETE_COPIES_SQL = `DELETE b FROM dbo.SeatBlock b JOIN dbo.Seat s ON s.TenantId = b.TenantId AND s.Id = b.SeatId
 WHERE b.TenantId = :tenantId AND b.ScreenId = :screenId AND s.ScreenLayoutId = :layoutId AND b.CarriedFromId IS NOT NULL;
SELECT @@ROWCOUNT AS deleted;`;

/** The first instant of a business date: the earliest of its clock hours (a day starts on a full hour). */
const startOfDay = (clock, businessDate) =>
  new Date(
    Math.min(
      ...Array.from({ length: 24 }, (_, h) =>
        clock.toUtc({ businessDate, time: `${String(h).padStart(2, '0')}:00` }),
      ).filter(Boolean),
    ),
  );

// Any block ever made on a seat of this version (released ones too: history points at the seats), except
// copies carried from the version before.
const LAYOUT_BLOCKED_SQL = `SELECT TOP 1 b.Id
  FROM dbo.SeatBlock b WITH (READCOMMITTEDLOCK)
  JOIN dbo.Seat s ON s.TenantId = b.TenantId AND s.Id = b.SeatId
 WHERE b.TenantId = :tenantId AND b.ScreenId = :screenId AND s.ScreenLayoutId = :layoutId
   AND b.CarriedFromId IS NULL;`;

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
    effectiveFrom: isoDay(r.EffectiveFromDate),
    effectiveTo: isoDay(r.EffectiveToDate),
    rowVersion: rowVersionB64(r),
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
      // Which ones shows can use is decided here, not in the admin; from all versions, not this page's.
      const { today } = await clockOfScreen(ctx, screenId);
      const inUse = await versionsInUse(ctx, [screenId], today());
      const usage = new Map(inUse.map((v) => [v.id, v.usage]));
      return pageResult(
        rows.map((r) => ({ ...layoutDto(plain(r)), usage: usage.get(r.Id) ?? null })),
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
          bind: {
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
    const latestFrom = latest && isoDay(latest.EffectiveFromDate);
    if (latestFrom && from < latestFrom)
      return at(`must be on or after the current version's start (${latestFrom})`, 'date.min');
    return null;
  }

  /**
   * D92: copy the blocks of the replaced version that reach into the new one's time. Staff confirm the seats
   * that are at another place now, by exactly their labels: a broken A5 must not become another chair unnoticed.
   * @returns {Promise<{ carried: number, moved: object[] }>}
   */
  async function carryBlocks(ctx, screenId, { oldLayoutId, newLayoutId, startsAtUtc, confirmed }) {
    const options = {
      replacements: {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        screenId,
        oldLayoutId,
        newLayoutId,
        startsAtUtc,
      },
      type: QueryTypes.SELECT,
    };
    const problems = await getSequelize().query(CARRY_PROBLEMS_SQL, options);
    const gone = problems.filter((p) => p.ToX === null);
    if (gone.length)
      throw new ConflictError(
        CODES.CONFLICT,
        "Some blocked seats don't exist in the new layout. Release them or put the seats back.",
        { reason: 'ACTIVE_BLOCKS', seats: gone.map((p) => p.Label) },
      );
    const moved = problems.map((p) => ({
      label: p.Label,
      from: { x: p.FromX, y: p.FromY },
      to: { x: p.ToX, y: p.ToY },
    }));
    const ok = new Set(confirmed);
    if (moved.length && (ok.size !== moved.length || moved.some((x) => !ok.has(x.label))))
      throw new ConflictError(
        CODES.CONFLICT,
        'Some blocked seats are at another place in the new layout. Check them and confirm.',
        { reason: 'BLOCKED_SEATS_MOVED', moved },
      );
    const [{ carried }] = await getSequelize().query(CARRY_BLOCKS_SQL, options);
    const halves = carried ? await getSequelize().query(COUPLE_HALVES_SQL, options) : [];
    if (halves.length)
      throw new ConflictError(
        CODES.CONFLICT,
        'Some couple seats of the new layout would be blocked on one half only. Block these seats too, or release the other half.',
        { reason: 'COUPLE_HALF_BLOCKED', seats: halves.map((s) => s.Label) },
      );
    return { carried, moved };
  }

  async function publish(ctx, screenId, { rowVersion, effectiveFrom, confirmMovedBlocks = [] }) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      await lockScreen(ctx, screenId);
      const draft = await draftOf(ctx, screenId);
      if (!draft) throw new NotFoundError();
      if (!Buffer.from(rowVersion, 'base64').equals(rowVersionOf(plain(draft)))) throw staleWrite();
      const clock = await clockOfScreen(ctx, screenId);
      const today = clock.today();
      const from = effectiveFrom || today;
      // Update lock: a concurrent publish waits here and then sees this one's version.
      const latest = await m().ScreenLayout.findOne({
        where: withTenant(ctx, { ScreenId: screenId, IsCurrent: true }),
        attributes: ['Id', 'EffectiveFromDate'],
        ...LOCK.UPDATE,
      });
      const latestFrom = latest && isoDay(latest.EffectiveFromDate);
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
      const { carried, moved } = latest
        ? await carryBlocks(ctx, screenId, {
            oldLayoutId: latest.Id,
            newLayoutId: draft.Id,
            startsAtUtc: startOfDay(clock, from),
            confirmed: confirmMovedBlocks,
          })
        : { carried: 0, moved: [] };
      // Capacity follows the latest published version (read-only on the screen).
      await m().Screen.update(
        { Capacity: draft.SeatCount, UpdatedBy: ctx.userId },
        { where: withTenant(ctx, { Id: screenId }), fields: ['Capacity', 'UpdatedBy', 'UpdatedAtUtc'] },
      );
      await audit(ctx, {
        action: 'LAYOUT_PUBLISHED',
        entity: 'ScreenLayout',
        entityId: draft.Id,
        after: {
          screenId,
          version: draft.Version,
          seatCount: draft.SeatCount,
          effectiveFrom: from,
          carriedBlocks: carried,
          movedSeats: moved,
        },
      });
      return seatMap(ctx, screenId, draft.Id);
    });
  }

  /**
   * D87: take back a published version that hasn't started yet: it becomes the draft again (to
   * correct and publish, or to discard) and the version before it runs on without an end date.
   * Only the latest version can be taken back, and not while a show uses it. Once a seat of it was ever
   * blocked, its seats are part of the history and can't be edited: publish a corrected version from the
   * same date. Copies of the older version's blocks don't count and are deleted (D92).
   */
  async function unschedule(ctx, screenId, layoutId, { rowVersion }) {
    const draftExists = () =>
      new ConflictError(CODES.CONFLICT, 'Publish or discard the current draft first.', {
        reason: 'DRAFT_EXISTS',
      });
    const work = async () => {
      await screens.findById(ctx, screenId, ['Id']);
      await lockScreen(ctx, screenId);
      const { today } = await clockOfScreen(ctx, screenId);
      // The same row first as publish and seat-block create.
      const current = await m().ScreenLayout.findOne({
        where: withTenant(ctx, { ScreenId: screenId, IsCurrent: true }),
        attributes: LAYOUT_ATTRS,
        ...LOCK.UPDATE,
      });
      if (!current || current.Id !== layoutId) {
        const other = await m().ScreenLayout.findOne({
          where: withTenant(ctx, { Id: layoutId, ScreenId: screenId }),
          attributes: ['Id'],
        });
        if (!other) throw new NotFoundError();
        throw new ConflictError(CODES.CONFLICT, 'Only the latest published version can be taken back.', {
          reason: 'NOT_LATEST',
        });
      }
      if (!Buffer.from(rowVersion, 'base64').equals(rowVersionOf(plain(current)))) throw staleWrite();
      const from = isoDay(current.EffectiveFromDate);
      if (from <= today())
        throw new ConflictError(CODES.CONFLICT, 'This version is already in use.', { reason: 'IN_EFFECT' });
      if (await draftOf(ctx, screenId, LOCK.UPDATE)) throw draftExists();
      // Update first, then look for shows and blocks (locks.js): the update waits for a block being created on
      // this version, whose shared lock an update lock alone doesn't wait for. A hit rolls it back.
      await m().ScreenLayout.update(
        {
          Status: LAYOUT_STATUS.DRAFT,
          IsCurrent: false,
          PublishedAtUtc: null,
          PublishedBy: null,
          EffectiveFromDate: null,
          EffectiveToDate: null,
          UpdatedBy: ctx.userId,
        },
        {
          where: withTenant(ctx, { Id: layoutId }),
          fields: [
            'Status',
            'IsCurrent',
            'PublishedAtUtc',
            'PublishedBy',
            'EffectiveFromDate',
            'EffectiveToDate',
            'UpdatedBy',
            'UpdatedAtUtc',
          ],
        },
      );
      // Whatever its status: one taken off sale, or cancelled without ever having a booking, has let go of it.
      const show = await m().Show.findOne({
        where: withTenant(ctx, { ScreenLayoutId: layoutId }),
        attributes: ['Id'],
        ...LOCK.COMMITTED,
      });
      if (show)
        throw new ConflictError(
          CODES.CONFLICT,
          'Shows use this version. Take them off sale or cancel them first. If tickets were sold, publish a corrected version instead.',
          { reason: 'SHOWS_EXIST' },
        );
      const scope = { tenantId: ctx.tenantId, screenId, layoutId };
      const [used] = await getSequelize().query(LAYOUT_BLOCKED_SQL, {
        replacements: scope,
        type: QueryTypes.SELECT,
      });
      if (used)
        throw new ConflictError(
          CODES.CONFLICT,
          'Seats of this version were blocked. Publish a corrected version from the same date instead.',
          { reason: 'SEATS_USED' },
        );
      await getSequelize().query(DELETE_COPIES_SQL, { replacements: scope, type: QueryTypes.SELECT });
      const previous = await m().ScreenLayout.findOne({
        where: withTenant(ctx, { ScreenId: screenId, Status: LAYOUT_STATUS.PUBLISHED }),
        attributes: ['Id', 'SeatCount'],
        order: [['Version', 'DESC']],
      });
      if (previous)
        await m().ScreenLayout.update(
          { IsCurrent: true, EffectiveToDate: null, UpdatedBy: ctx.userId },
          {
            where: withTenant(ctx, { Id: previous.Id }),
            fields: ['IsCurrent', 'EffectiveToDate', 'UpdatedBy', 'UpdatedAtUtc'],
          },
        );
      await m().Screen.update(
        { Capacity: previous ? previous.SeatCount : 0, UpdatedBy: ctx.userId },
        { where: withTenant(ctx, { Id: screenId }), fields: ['Capacity', 'UpdatedBy', 'UpdatedAtUtc'] },
      );
      await audit(ctx, {
        action: 'LAYOUT_UNSCHEDULED',
        entity: 'ScreenLayout',
        entityId: layoutId,
        before: { screenId, version: current.Version, effectiveFrom: from },
        after: { status: LAYOUT_STATUS.DRAFT },
      });
      return seatMap(ctx, screenId, layoutId);
    };
    try {
      return await withTransaction(ctx, work);
    } catch (err) {
      // A new draft saved after the look above: the filtered unique index lets one through.
      if (err instanceof UniqueConstraintError) throw draftExists();
      throw err;
    }
  }

  async function discard(ctx, screenId, { rowVersion }) {
    return withTransaction(ctx, async () => {
      await screens.findById(ctx, screenId, ['Id']);
      // Layout row first, then its seats: the order every layout write follows, so a discard
      // racing a save or a publish can't deadlock (R8, A6.11). saveDraft and discard read the
      // draft with LOCK.UPDATE; publish reads it plainly but its first statements are UPDATEs that
      // X-lock the layout rows before it reads or refers to a seat (to carry the blocks), so it never
      // holds a seat while waiting on a layout.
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

  return { list, get, saveDraft, publish, unschedule, discard, seatMap };
}

module.exports = {
  CARRY_PROBLEMS_SQL,
  CARRY_BLOCKS_SQL,
  COUPLE_HALVES_SQL,
  DELETE_COPIES_SQL,
  LAYOUT_BLOCKED_SQL,
  createScreenLayouts,
  INSERT_SEATS_SQL,
  SEAT_MAP_SQL,
  layoutDto,
};
