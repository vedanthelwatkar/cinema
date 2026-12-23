'use strict';
// Simple tenant masters on the generic pattern (docs/backoffice.md → Masters). Code and Name
// are unique per tenant (D34). Mockup field lists, our naming (docs/reference/mockups).
const Joi = require('joi');
const { CHANNEL_TYPES, MODULES, SYSTEM_SALES_CHANNELS } = require('@cbp/common/constants');
const { ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { defineMaster } = require('./defineMaster');
const f = require('./fields');

const nameField = (max = 100) => ({
  column: 'Name',
  schema: f.name(max),
  required: true,
  search: true,
  sort: true,
});
const codeField = () => ({ column: 'Code', schema: f.code(20), required: true, search: true, sort: true });
const description = () => ({ column: 'Description', schema: f.text(300) });
const channelType = () => ({
  schema: Joi.string().valid(...Object.values(CHANNEL_TYPES)),
  required: true,
  filter: true,
  sort: true,
});
const uniques = (t) => ({ [`UQ_${t}_TenantId_Code`]: 'code', [`UQ_${t}_TenantId_Name`]: 'name' });

function simple({ key, model, plural, fields = {}, defaultSort = 'name', name = nameField(), ...rest }) {
  return defineMaster({
    key,
    model,
    entity: model,
    plural,
    defaultSort,
    fields: { name, code: codeField(), ...fields, description: description() },
    unique: uniques(model),
    ...rest,
  });
}

const SYSTEM_CODES = new Set(SYSTEM_SALES_CHANNELS.map((c) => c.code));

/** System channels (seeded per tenant) keep their name, code and type, and stay active. */
async function salesChannelRules(ctx, input, { op, existing }) {
  // System codes are reserved for the seeded channels (also ones added in later releases). An
  // ordinary row that already holds a code reserved later stays editable while it keeps it.
  const recoded = op === 'update' && !existing.IsSystem && input.code !== existing.Code;
  if ((op === 'create' || recoded) && SYSTEM_CODES.has(input.code))
    throw new ValidationError('Request validation failed.', [
      { path: 'body.code', message: 'is reserved for a system channel', type: 'any.reserved' },
    ]);
  if (!existing || !existing.IsSystem) return;
  if (op === 'deactivate')
    throw new ConflictError(CODES.CONFLICT, 'A system sales channel cannot be deactivated.', {
      reason: 'SYSTEM_ROW',
    });
  if (op === 'update') {
    const changed = [
      ['name', 'Name'],
      ['code', 'Code'],
      ['channelType', 'ChannelType'],
    ].filter(([k, col]) => input[k] !== existing[col]);
    if (changed.length)
      throw new ValidationError(
        'A system sales channel keeps its name, code and type.',
        changed.map(([k]) => ({
          path: `body.${k}`,
          message: 'cannot change on a system channel',
          type: 'system.readOnly',
        })),
      );
  }
}

const TENANT_MASTERS = [
  simple({
    key: 'areas',
    model: 'Area',
    plural: 'Areas',
    fields: {
      cityId: { column: 'CityId', schema: f.id(), filter: true, ref: { model: 'City', scope: 'global' } },
      pincode: { column: 'Pincode', schema: f.pincode(), search: true },
    },
    usedBy: [{ model: 'Cinema', column: 'AreaId', label: 'cinema' }],
    // The same area name may exist in several cities, once per city (N12).
    unique: { UQ_Area_TenantId_Code: 'code', UQ_Area_TenantId_CityId_Name: 'name' },
  }),
  simple({
    key: 'regions',
    model: 'Region',
    plural: 'Regions',
    usedBy: [{ model: 'Cinema', column: 'RegionId', label: 'cinema' }],
  }),
  simple({
    key: 'territories',
    model: 'Territory',
    plural: 'Territories',
    fields: {
      stateId: { column: 'StateId', schema: f.id(), filter: true, ref: { model: 'State', scope: 'global' } },
    },
    usedBy: [{ model: 'Cinema', column: 'TerritoryId', label: 'cinema' }],
  }),
  simple({
    key: 'film-territories',
    model: 'FilmTerritory',
    plural: 'FilmTerritories',
    // Refused while an active movie's distributor terms use the territory (lazy require: see seat-categories).
    lockedChecks: (...args) => require('./movieMasters').territoryInUse(...args),
  }),
  simple({
    key: 'cinema-types',
    model: 'CinemaType',
    plural: 'CinemaTypes',
    usedBy: [{ model: 'Cinema', column: 'CinemaTypeId', label: 'cinema' }],
  }),
  simple({
    key: 'cinema-tiers',
    model: 'CinemaTier',
    plural: 'CinemaTiers',
    usedBy: [{ model: 'Cinema', column: 'CinemaTierId', label: 'cinema' }],
  }),
  simple({
    key: 'cinema-ratings',
    model: 'CinemaRating',
    plural: 'CinemaRatings',
    defaultSort: 'sortOrder',
    fields: { sortOrder: { column: 'SortOrder', schema: f.sortOrder(), default: 0, sort: true } },
    usedBy: [{ model: 'Cinema', column: 'CinemaRatingId', label: 'cinema' }],
  }),
  simple({
    key: 'payment-modes',
    model: 'PaymentMode',
    plural: 'PaymentModes',
    fields: {
      modeType: { column: 'ModeType', ...channelType() },
      requiresGateway: { column: 'RequiresGateway', schema: Joi.boolean(), default: false, type: 'boolean' },
    },
  }),
  simple({
    key: 'seat-categories',
    model: 'SeatCategory',
    plural: 'SeatCategories',
    // Seat maps are drawn in the category colours: staff who see screens need them.
    readableWith: [MODULES.Screens],
    name: nameField(50),
    defaultSort: 'sortOrder',
    fields: {
      sortOrder: { column: 'SortOrder', schema: f.sortOrder(), default: 0, sort: true },
      colorHex: { column: 'ColorHex', schema: f.hexColor(), required: true },
      // Offered on online channels (website, app, partners); POS always sees every category.
      showOnline: {
        column: 'ShowOnline',
        schema: Joi.boolean(),
        default: true,
        type: 'boolean',
        filter: true,
      },
      // Set through PUT /:id/icon (D80); null = no icon. Clients use it as the icon's cache key.
      iconSha256: { column: 'IconSha256', readOnly: true, openapiType: 'string', nullable: true },
    },
    // Refused while a current or draft seat layout uses the category (D42). Required lazily so
    // this config module doesn't load @cbp/db (tests build their fake DB from it).
    lockedChecks: (...args) => require('./screenMasters').seatCategoryLocks(...args),
  }),
  simple({
    key: 'sales-channels',
    model: 'SalesChannel',
    plural: 'SalesChannels',
    fields: {
      channelType: { column: 'ChannelType', ...channelType() },
      isSystem: { column: 'IsSystem', readOnly: true, default: false, type: 'boolean' },
    },
    beforeWrite: salesChannelRules,
    // Refused while online seat rules use the channel (lazy require: see seat-categories).
    lockedChecks: (...args) => require('./screenMasters').salesChannelLocks(...args),
  }),
];

module.exports = { TENANT_MASTERS, SYSTEM_CODES, salesChannelRules };
