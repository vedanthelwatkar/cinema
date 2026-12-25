'use strict';
// The settings of a hold and what they may be: a typing mistake must not lock seats for a year.
const { withTenant, getModels, Op } = require('@cbp/db');
const { TENANT_SETTING_DEFAULTS, SALE_SIDES } = require('@cbp/common/constants');
const { limitsOf } = require('./hoarding');

const SETTINGS = Object.freeze({
  HOLD_TTL_SECONDS: { min: 60, max: 3600 },
  MAX_SEATS_PER_BOOKING: { min: 1, max: 50 },
  MAX_HELD_SEATS_PER_ADDRESS: { min: 1, max: 1000 },
});
// The company's limit is for customers and partners; a counter sells to school groups too (D126). This one only
// is technical:
// the answer must fit the 64 KB an Idempotency-Key keeps, or a counter whose answer got lost can't ask for it again.
const MAX_SEATS_AT_BOX_OFFICE = 200;
const within = ({ min, max }, n) => Math.min(max, Math.max(min, n));

async function loadSettings(ctx) {
  const stored = await getModels().TenantSetting.findAll({
    where: withTenant(ctx, { Key: { [Op.in]: Object.keys(SETTINGS) } }),
    attributes: ['Key', 'Value'],
  });
  const byKey = new Map(stored.map((s) => [s.Key, Number(s.Value)]));
  // A value that isn't a whole number above 0 counts as not set.
  return Object.fromEntries(
    Object.entries(SETTINGS).map(([key, limits]) => {
      const n = byKey.get(key);
      const value = Number.isSafeInteger(n) && n > 0 ? n : Number(TENANT_SETTING_DEFAULTS[key]);
      return [key, within(limits, value)];
    }),
  );
}

/** What this seller may hold, and for how long: the partner key's own time, else the company's. */
const holdLimits = (settings, seller) =>
  limitsOf(settings, within(SETTINGS.HOLD_TTL_SECONDS, seller.holdTtlSeconds ?? settings.HOLD_TTL_SECONDS));

/** The most seats this seller may ask for at once. */
const maxSeats = (settings, seller) =>
  seller.side === SALE_SIDES.POS ? MAX_SEATS_AT_BOX_OFFICE : settings.MAX_SEATS_PER_BOOKING;

module.exports = { loadSettings, holdLimits, maxSeats, MAX_SEATS_AT_BOX_OFFICE };
