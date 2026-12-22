'use strict';
// "Refs added by this save must be active; ones already on the record may stay": the one rule of
// every whole-list tab (movie tabs, rebates, screen formats).
const { withTenant, getModels, Op, LOCK } = require('@cbp/db');

/**
 * 400 details for items whose `key` was added by this save but isn't an active ref: one query.
 * Tenant refs are read with LOCK.HOLD, so they can't be deactivated under us (D40).
 */
async function addedInactive(ctx, modelName, items, key, before, pathOf, { tenant = false } = {}) {
  const had = new Set(before);
  const added = [...new Set(items.map((i) => i[key]).filter((id) => !had.has(id)))];
  if (!added.length) return [];
  const where = { Id: { [Op.in]: added }, IsActive: true };
  const rows = await getModels()[modelName].findAll({
    where: tenant ? withTenant(ctx, where) : where,
    attributes: ['Id'],
    ...(tenant ? LOCK.HOLD : {}),
  });
  const ok = new Set([...had, ...rows.map((r) => r.Id)]);
  return items.flatMap((it, i) =>
    ok.has(it[key])
      ? []
      : [{ path: pathOf(i), message: 'does not exist or is inactive', type: 'ref.invalid' }],
  );
}

module.exports = { addedInactive };
