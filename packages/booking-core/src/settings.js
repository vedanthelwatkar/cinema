'use strict';
// The settings of a hold. What they may be: TENANT_SETTING_LIMITS, also used by the settings screen (D140).
const { withTenant, getModels, Op } = require('@cbp/db');
const { TENANT_SETTING_LIMITS, SALE_SIDES } = require('@cbp/common/constants');
const { readTenantSetting } = require('@cbp/common/tenantSettings');
const { limitsOf } = require('./hoarding');

const KEYS = ['HOLD_TTL_SECONDS', 'MAX_SEATS_PER_BOOKING', 'MAX_HELD_SEATS_PER_ADDRESS'];
// The company's limit is for customers and partners; a counter sells to school groups too (D126). This one only
// is technical:
// the answer must fit the 64 KB an Idempotency-Key keeps, or a counter whose answer got lost can't ask for it again.
const MAX_SEATS_AT_BOX_OFFICE = 200;
const within = ({ min, max }, n) => Math.min(max, Math.max(min, n));

async function loadSettings(ctx) {
  const stored = await getModels().TenantSetting.findAll({
    where: withTenant(ctx, { Key: { [Op.in]: KEYS } }),
    attributes: ['Key', 'Value'],
  });
  const byKey = new Map(stored.map((s) => [s.Key, s.Value]));
  return Object.fromEntries(KEYS.map((key) => [key, readTenantSetting(key, byKey.get(key))]));
}

/** What this seller may hold, and for how long: the partner key's own time, else the company's. */
const holdLimits = (settings, seller) =>
  limitsOf(
    settings,
    within(TENANT_SETTING_LIMITS.HOLD_TTL_SECONDS, seller.holdTtlSeconds ?? settings.HOLD_TTL_SECONDS),
  );

/** The most seats this seller may ask for at once. */
const maxSeats = (settings, seller) =>
  seller.side === SALE_SIDES.POS ? MAX_SEATS_AT_BOX_OFFICE : settings.MAX_SEATS_PER_BOOKING;

module.exports = { loadSettings, holdLimits, maxSeats, MAX_SEATS_AT_BOX_OFFICE };
