'use strict';
// Simple tenant masters on the generic pattern (docs/backoffice.md → Masters). Code and Name
// are unique per tenant (D34). Mockup field lists, our naming (docs/reference/mockups).
const Joi = require('joi');
const {
  CHANNEL_CATEGORY_IDS,
  CHANNEL_TYPES,
  MODULES,
  SYSTEM_SALES_CHANNELS,
} = require('@cbp/common/constants');
const { ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { assertTenantWide } = require('../services/tenantWide');
const { defineMaster } = require('./defineMaster');
const f = require('./fields');

const nameField = (max = 100) => ({
  column: 'Name',
  schema: f.name(max),
  required: true,
  search: true,
  sort: true,
});
const codeField = (schema = f.code(20)) => ({
  column: 'Code',
  schema,
  required: true,
  search: true,
  sort: true,
});
/** The client's tables take capital letters, digits and _ only (D102). */
const clientCode = (max) =>
  codeField(
    Joi.string()
      .trim()
      .uppercase()
      .max(max)
      .pattern(/^[A-Z0-9_]+$/, 'letters, digits and _'),
  );
const description = (max = 300) => ({ column: 'Description', schema: f.text(max) });
const channelType = () => ({
  schema: Joi.string().valid(...Object.values(CHANNEL_TYPES)),
  required: true,
  filter: true,
  sort: true,
});
const uniques = (t) => ({ [`UQ_${t}_TenantId_Code`]: 'code', [`UQ_${t}_TenantId_Name`]: 'name' });

/** Every list here is shared by all cinemas of the company, so only a tenant-wide user changes it (D105). */
function simple({
  key,
  model,
  plural,
  fields = {},
  defaultSort = 'name',
  name = nameField(),
  code = codeField(),
  about = description(),
  beforeWrite,
  ...rest
}) {
  return defineMaster({
    key,
    model,
    entity: model,
    plural,
    defaultSort,
    fields: { name, code, ...fields, description: about },
    unique: uniques(model),
    // Every write, activate and deactivate too; after the 404 lookup.
    beforeWrite: async (ctx, input, info) => {
      assertTenantWide(ctx, 'This list belongs to every cinema');
      if (beforeWrite) await beforeWrite(ctx, input, info);
    },
    ...rest,
  });
}

const SYSTEM_CODES = new Set(SYSTEM_SALES_CHANNELS.map((c) => c.code));

/** A channel sells active sales modules (System.Module); one retired since may stay on a channel that has it. */
async function checkModules(input, existing) {
  const kept = new Set(existing ? JSON.parse(existing.AllowedModules) : []);
  const added = input.allowedModules.filter((code) => !kept.has(code));
  if (!added.length) return;
  const { getModels, Op } = require('@cbp/db');
  const found = await getModels().Module.findAll({
    where: { Code: { [Op.in]: added }, IsActive: true, IsSalesModule: true },
    attributes: ['Code'],
  });
  const ok = new Set(found.map((m) => m.Code));
  const bad = added.filter((code) => !ok.has(code));
  if (bad.length)
    throw new ValidationError(
      'Request validation failed.',
      bad.map((code) => ({
        path: `body.allowedModules.${input.allowedModules.indexOf(code)}`,
        message: 'is not an active sales module',
        type: 'ref.invalid',
      })),
    );
}

/** System channels (seeded per tenant) keep their name, code and type, and stay active. */
async function salesChannelRules(ctx, input, { op, existing }) {
  if (op === 'create' || op === 'update') await checkModules(input, existing);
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
    key: 'territories',
    model: 'Territory',
    plural: 'Territories',
    fields: {
      stateId: { column: 'StateId', schema: f.id(), filter: true, ref: { model: 'State', scope: 'global' } },
    },
    usedBy: [{ model: 'Cinema', column: 'TerritoryId', label: 'cinema' }],
  }),
  simple({
    key: 'cinema-types',
    model: 'CinemaType',
    plural: 'CinemaTypes',
    code: clientCode(20),
    about: description(500),
    usedBy: [{ model: 'Cinema', column: 'CinemaTypeId', label: 'cinema' }],
  }),
  simple({
    key: 'seat-categories',
    model: 'SeatCategory',
    plural: 'SeatCategories',
    // Seat maps are drawn in the category colours, a show has a price for each, and a cinema's seat rules name them.
    readableWith: [MODULES.Screens, MODULES.Schedules, MODULES.Cinemas, MODULES.Vouchers],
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
    // A show is opened on channels, and a screen's online seat rules name them.
    readableWith: [MODULES.Schedules, MODULES.Screens],
    name: nameField(150),
    code: clientCode(30),
    about: description(500),
    fields: {
      channelType: {
        column: 'ChannelType',
        ...channelType(),
        derive: (type) => ({ SalesChannelCategoryId: CHANNEL_CATEGORY_IDS[type] }),
      },
      allowedModules: {
        column: 'AllowedModules',
        schema: Joi.array()
          .items(
            Joi.string()
              .max(30)
              .pattern(/^[A-Z0-9_]+$/, 'module code'),
          )
          .unique()
          .max(20),
        // Required, not "left out = none": a save that forgets it must not empty the channel.
        required: true,
        type: 'json',
      },
      isSystem: { column: 'IsSystem', readOnly: true, default: false, type: 'boolean' },
    },
    beforeWrite: salesChannelRules,
    // Refused while online seat rules use the channel (lazy require: see seat-categories).
    lockedChecks: (...args) => require('./screenMasters').salesChannelLocks(...args),
  }),
];

module.exports = { TENANT_MASTERS, SYSTEM_CODES, salesChannelRules };
