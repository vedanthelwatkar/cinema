'use strict';
// The company's own settings (docs/backoffice.md → Settings, D140): rows of TenantSetting, shown and saved as one record.
const { withTransaction, withTenant, getModels, LOCK, Op } = require('@cbp/db');
const { fieldError, staleWrite } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { readTenantSetting } = require('@cbp/common/tenantSettings');
const { assertTenantWide } = require('./tenantWide');

const FIELDS = Object.freeze({
  holdMinutes: 'HOLD_TTL_SECONDS',
  maxSeatsPerBooking: 'MAX_SEATS_PER_BOOKING',
  maxHeldSeatsPerAddress: 'MAX_HELD_SEATS_PER_ADDRESS',
  businessDayStartHour: 'BUSINESS_DAY_START_HOUR',
});
const NONE = Buffer.alloc(8);

const load = (ctx, lock = {}) =>
  getModels().TenantSetting.findAll({
    where: withTenant(ctx, { Key: { [Op.in]: Object.values(FIELDS) } }),
    attributes: ['Key', 'Value', 'RowVersion'],
    ...lock,
  });

/** The values in use, also where a row is missing or holds nonsense. */
function toDto(rows) {
  const stored = new Map(rows.map((r) => [r.Key, r.Value]));
  const values = Object.fromEntries(
    Object.entries(FIELDS).map(([field, key]) => [field, readTenantSetting(key, stored.get(key))]),
  );
  // Versions only grow in the whole database, so the highest one changes with any of the rows.
  const newest = rows
    .map((r) => Buffer.from(r.RowVersion))
    .reduce((a, b) => (Buffer.compare(a, b) < 0 ? b : a), NONE);
  return {
    ...values,
    holdMinutes: Math.round(values.holdMinutes / 60),
    rowVersion: newest.toString('base64'),
  };
}

/** A new cinema takes the business hours that start at this hour (cinemaMasters.js): without them it couldn't be saved. */
async function assertBusinessHours(hour) {
  const row = await getModels().CinemaBusinessHours.findOne({
    where: { IsActive: true, BusinessDayStartTime: `${String(hour).padStart(2, '0')}:00:00` },
    attributes: ['Id'],
  });
  if (!row)
    throw fieldError('body.businessDayStartHour', 'no business hours start at this hour', 'ref.invalid');
}

const getSettings = (ctx) => withTransaction(ctx, async () => toDto(await load(ctx)));

function updateSettings(ctx, { rowVersion, ...input }) {
  assertTenantWide(ctx, 'Settings apply to the whole company');
  if (input.maxHeldSeatsPerAddress < input.maxSeatsPerBooking)
    throw fieldError(
      'body.maxHeldSeatsPerAddress',
      'must be at least the seats per booking, or one full booking would be refused',
      'number.min',
    );
  return withTransaction(ctx, async () => {
    const { Tenant, TenantSetting } = getModels();
    // One save at a time per company: with a row missing there would be nothing to lock or compare.
    await Tenant.findOne({ where: { Id: ctx.tenantId }, attributes: ['Id'], ...LOCK.UPDATE });
    const rows = await load(ctx, LOCK.COMMITTED);
    const before = toDto(rows);
    if (before.rowVersion !== rowVersion) throw staleWrite();
    // Only a new hour: hours switched off later must not block the other settings.
    if (input.businessDayStartHour !== before.businessDayStartHour)
      await assertBusinessHours(input.businessDayStartHour);

    const present = new Set(rows.map((r) => r.Key));
    const valueOf = (field) => String(field === 'holdMinutes' ? input[field] * 60 : input[field]);
    const missing = Object.entries(FIELDS).filter(([, key]) => !present.has(key));
    // Compared as shown: a hold time of 90 seconds stays until somebody changes the minutes.
    const changed = Object.entries(FIELDS).filter(
      ([field, key]) => present.has(key) && input[field] !== before[field],
    );
    if (!changed.length && !missing.length) return before;
    for (const [field, Key] of changed)
      await TenantSetting.update(
        { Value: valueOf(field), UpdatedBy: ctx.userId },
        { where: withTenant(ctx, { Key }), fields: ['Value', 'UpdatedBy', 'UpdatedAtUtc'] },
      );
    if (missing.length)
      await TenantSetting.bulkCreate(
        missing.map(([field, Key]) => ({
          TenantId: ctx.tenantId,
          Key,
          Value: valueOf(field),
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        })),
      );
    const after = toDto(await load(ctx));
    await audit(ctx, {
      action: 'SETTINGS_UPDATED',
      entity: 'settings',
      entityId: ctx.tenantId,
      before,
      after,
    });
    return after;
  });
}

module.exports = { getSettings, updateSettings };
