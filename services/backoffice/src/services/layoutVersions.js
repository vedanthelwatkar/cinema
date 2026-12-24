'use strict';
// Which published layout versions of a screen are in use (D81, D87): the one rule behind seat
// blocks, seat channel rules, the layout list (`usage`) and seat category deactivation.
//   IN_USE     its first day has come and its last day hasn't passed
//   SCHEDULED  it starts later, and no higher version replaces it from its own first day (no show
//              would ever use it then)
//   null       a draft, over, or replaced before it starts
// Days are business dates at the cinema (cinemaClock.js). Two versions can both be IN_USE on the day
// one replaces the other: the higher version wins for a new show, and both have seats to block.
const { withTenant, getModels, Op } = require('@cbp/db');
const { isoDay } = require('@cbp/common/time');
const { LAYOUT_STATUS } = require('@cbp/common/constants');

const LAYOUT_USAGE = Object.freeze({ IN_USE: 'IN_USE', SCHEDULED: 'SCHEDULED' });

/** @param {object} v a version @param {object[]} all every version of the screen that isn't over */
function usageOf(v, all, today) {
  const from = isoDay(v.EffectiveFromDate);
  const to = isoDay(v.EffectiveToDate);
  if (v.Status !== LAYOUT_STATUS.PUBLISHED || (to && to < today)) return null;
  if (!from || from <= today) return LAYOUT_USAGE.IN_USE;
  const replaced = all.some(
    (n) =>
      n.ScreenId === v.ScreenId &&
      n.Status === LAYOUT_STATUS.PUBLISHED &&
      n.Version > v.Version &&
      isoDay(n.EffectiveFromDate) === from,
  );
  return replaced ? null : LAYOUT_USAGE.SCHEDULED;
}

/**
 * The versions in use or scheduled on `today` (one query; a screen has few that aren't over).
 * No lock: a caller that writes holds the screen's current version first, as publishing does.
 * @returns {Promise<{ id: number, screenId: number, usage: string, from: string|null, to: string|null }[]>}
 */
async function versionsInUse(ctx, screenIds, today) {
  const rows = await getModels().ScreenLayout.findAll({
    where: withTenant(ctx, {
      ScreenId: { [Op.in]: screenIds },
      Status: LAYOUT_STATUS.PUBLISHED,
      [Op.or]: [{ EffectiveToDate: null }, { EffectiveToDate: { [Op.gte]: today } }],
    }),
    attributes: ['Id', 'ScreenId', 'Version', 'Status', 'EffectiveFromDate', 'EffectiveToDate'],
  });
  return rows
    .map((r) => ({
      id: r.Id,
      screenId: r.ScreenId,
      usage: usageOf(r, rows, today),
      from: isoDay(r.EffectiveFromDate),
      to: isoDay(r.EffectiveToDate),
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
        OR l.EffectiveToDate >= CAST(DATEADD(DAY, -1, SYSUTCDATETIME()) AS DATE))`;

module.exports = { LAYOUT_USAGE, usageOf, versionsInUse, CATEGORY_IN_USE_SQL };
