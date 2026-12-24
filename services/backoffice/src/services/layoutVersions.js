'use strict';
// Which published layout versions of a screen are in use (D81, D87, D92): the one rule behind seat
// blocks, seat channel rules, the layout list (`usage`) and seat category deactivation.
//   IN_USE     its first day has come, and its last day hasn't passed or a future show uses it
//   SCHEDULED  it starts later, and no higher version replaces it from its own first day (no new show
//              would use it then) or a future show uses it already
//   null       a draft, over, or replaced before it starts, with no future show
// Days are business dates at the cinema (cinemaClock.js). Two versions can both be IN_USE on the day
// one replaces the other: the higher version wins for a new show, and both have seats to block.
const { withTenant, getModels, literal, Op } = require('@cbp/db');
const { isoDay } = require('@cbp/common/time');
const { LAYOUT_STATUS } = require('@cbp/common/constants');

const LAYOUT_USAGE = Object.freeze({ IN_USE: 'IN_USE', SCHEDULED: 'SCHEDULED' });

/** @param {object} v a version, with LastShowDate @param {object[]} all every published version of the screen */
function usageOf(v, all, today) {
  const from = isoDay(v.EffectiveFromDate);
  const to = isoDay(v.EffectiveToDate);
  const hasShows = Boolean(v.LastShowDate);
  if (v.Status !== LAYOUT_STATUS.PUBLISHED || (to && to < today && !hasShows)) return null;
  if (!from || from <= today) return LAYOUT_USAGE.IN_USE;
  const replaced = all.some(
    (n) =>
      n.ScreenId === v.ScreenId &&
      n.Status === LAYOUT_STATUS.PUBLISHED &&
      n.Version > v.Version &&
      isoDay(n.EffectiveFromDate) === from,
  );
  return replaced && !hasShows ? null : LAYOUT_USAGE.SCHEDULED;
}

/**
 * The versions in use or scheduled on `today` (one query; a screen has few versions).
 * No lock here: a caller that writes about one screen holds the screen lock (screenLock.js).
 * `to` is the last day a show can use it: its own last day or its last show's, whichever is later.
 * @returns {Promise<{ id: number, screenId: number, usage: string, from: string|null, to: string|null,
 *   lastShowEndsAtUtc: Date|null }[]>}
 */
async function versionsInUse(ctx, screenIds, today) {
  const rows = await getModels().ScreenLayout.findAll({
    where: withTenant(ctx, {
      ScreenId: { [Op.in]: screenIds },
      Status: LAYOUT_STATUS.PUBLISHED,
    }),
    attributes: [
      'Id',
      'ScreenId',
      'Version',
      'Status',
      'EffectiveFromDate',
      'EffectiveToDate',
      // The business date of its last future show (futureShows.js: not cancelled, not ended), or NULL.
      [
        literal(
          "(SELECT MAX(sh.BusinessDate) FROM dbo.Show sh WHERE sh.TenantId = [ScreenLayout].[TenantId] AND sh.ScreenLayoutId = [ScreenLayout].[Id] AND sh.Status <> 'CANCELLED' AND sh.EndsAtUtc > SYSUTCDATETIME())",
        ),
        'LastShowDate',
      ],
      // A night show can end after the next business day has begun.
      [
        literal(
          "(SELECT MAX(sh.EndsAtUtc) FROM dbo.Show sh WHERE sh.TenantId = [ScreenLayout].[TenantId] AND sh.ScreenLayoutId = [ScreenLayout].[Id] AND sh.Status <> 'CANCELLED' AND sh.EndsAtUtc > SYSUTCDATETIME())",
        ),
        'LastShowEndsAtUtc',
      ],
    ],
    raw: true,
  });
  const lastDay = (r) => {
    const [to, show] = [isoDay(r.EffectiveToDate), isoDay(r.LastShowDate)];
    return to && show && show > to ? show : to;
  };
  return rows
    .map((r) => ({
      id: r.Id,
      screenId: r.ScreenId,
      usage: usageOf(r, rows, today),
      from: isoDay(r.EffectiveFromDate),
      to: lastDay(r),
      lastShowEndsAtUtc: r.LastShowEndsAtUtc ?? null,
    }))
    .filter((v) => v.usage !== null);
}

/**
 * Seat category deactivation, across every cinema of the company, so on purpose wider than the rule
 * above: one day of slack covers every time zone and business-day start, and a scheduled version that
 * was replaced still counts, because taking the later one back puts it in use again.
 */
const CATEGORY_IN_USE_SQL = `SELECT TOP 1 l.Id AS layoutId
  FROM dbo.Seat s WITH (READCOMMITTEDLOCK)
  JOIN dbo.ScreenLayout l WITH (READCOMMITTEDLOCK) ON l.TenantId = s.TenantId AND l.Id = s.ScreenLayoutId
 WHERE s.TenantId = :tenantId AND s.SeatCategoryId = :categoryId AND (l.IsCurrent = 1 OR l.Status = 'DRAFT'
        OR l.EffectiveToDate >= CAST(DATEADD(DAY, -1, SYSUTCDATETIME()) AS DATE)
        OR EXISTS (SELECT 1 FROM dbo.Show sh WITH (READCOMMITTEDLOCK) WHERE sh.TenantId = l.TenantId
              AND sh.ScreenLayoutId = l.Id AND sh.Status <> 'CANCELLED' AND sh.EndsAtUtc > SYSUTCDATETIME()))`;

module.exports = { LAYOUT_USAGE, usageOf, versionsInUse, CATEGORY_IN_USE_SQL };
