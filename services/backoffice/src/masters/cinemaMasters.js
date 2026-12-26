'use strict';
// Cinema on the generic master pattern (docs/backoffice.md → Cinema; mockups
// Cinema-Opening-Masters, V1_CinemaOpeningMaster). Permission module Cinemas. Staff restricted
// by UserCinema see only their cinemas (scopeWhere → cinemaScope, out of scope = 404) and
// can't create new ones (D38). Operating hours are a sub-resource (services/cinemaHours.service.js).
const Joi = require('joi');
const { fieldError, ForbiddenError } = require('@cbp/common/errors');
const { holds } = require('@cbp/common/auth/middleware');
const { isTenantWide, assertTenantWide } = require('../services/tenantWide');
const { getModels, withTenant, cinemaScope, LOCK } = require('@cbp/db');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { readTenantSetting } = require('@cbp/common/tenantSettings');
const india = require('@cbp/common/india');
const { defineMaster, timeText } = require('./defineMaster');
const { assertCityInState } = require('./companyMasters');
const { assertNoFutureShows } = require('../services/futureShows');
const f = require('./fields');

const ref = (column, model, scope, extra = {}) => ({
  column,
  schema: f.id(),
  ref: { model, scope },
  ...extra,
});

/** TenantSetting BUSINESS_DAY_START_HOUR, else the platform default. */
async function tenantBusinessDayStart(ctx) {
  const { TenantSetting } = getModels();
  const row = await TenantSetting.findOne({
    where: withTenant(ctx, { Key: 'BUSINESS_DAY_START_HOUR' }),
    attributes: ['Value'],
  });
  return readTenantSetting('BUSINESS_DAY_START_HOUR', row?.Value);
}

// F10 (D89): these reach beyond the cinema itself: tax (company, GSTIN, state) and the business
// day and local times of every show and booking (time zone, day start). Staff limited to some
// cinemas may edit the rest of their cinema, not these.
const TENANT_WIDE_FIELDS = [
  ['companyId', 'CompanyId'],
  ['gstinOverride', 'GstinOverride'],
  ['stateId', 'StateId'],
  ['timeZoneId', 'TimeZoneId'],
  ['businessHoursId', 'CinemaBusinessHoursId'],
];

function assertTenantWideFields(ctx, input, existing) {
  if (isTenantWide(ctx)) return;
  const changed = TENANT_WIDE_FIELDS.filter(
    ([field, column]) => input[field] !== undefined && (input[field] ?? null) !== (existing[column] ?? null),
  ).map(([field]) => field);
  if (changed.length)
    assertTenantWide(ctx, `A cinema's ${changed.join(', ')} affect tax and the business day`);
}

/**
 * D102: the cinema picks a shared business-hours row; its start hour is copied to the cinema, where the code
 * reads it. Nothing picked: a new cinema takes the row for the company's default hour, an existing one keeps
 * its row. The row is read with LOCK.HOLD: its start can't change until this cinema is saved, and that change
 * then sees the cinema (businessHoursLocks).
 */
async function setBusinessHours(ctx, input, existing) {
  input.businessHoursId ??= existing ? existing.CinemaBusinessHoursId : null;
  if (existing && input.businessHoursId === existing.CinemaBusinessHoursId) {
    input.businessDayStartHour = existing.BusinessDayStartHour;
    return;
  }
  const where = { IsActive: true };
  if (input.businessHoursId) where.Id = input.businessHoursId;
  else {
    const hour = await tenantBusinessDayStart(ctx);
    where.BusinessDayStartTime = `${String(hour).padStart(2, '0')}:00:00`;
  }
  const row = await getModels().CinemaBusinessHours.findOne({
    where,
    attributes: ['Id', 'BusinessDayStartTime'],
    order: [['Id', 'ASC']],
    ...LOCK.HOLD,
  });
  if (!row)
    throw fieldError('body.businessHoursId', 'choose the business hours of this cinema', 'any.required');
  input.businessHoursId = row.Id;
  input.businessDayStartHour = Number(timeText(row.BusinessDayStartTime).slice(0, 2));
}

async function cinemaRules(ctx, input, { op, existing }) {
  if (op !== 'create' && op !== 'update') return;
  const models = getModels();
  await setBusinessHours(ctx, input, existing);
  // After the business-hours default (null keeps the current row), before any other lookup.
  if (op === 'update') assertTenantWideFields(ctx, input, existing);

  await assertCityInState(ctx, input, 'cityId', 'stateId');
  if (!existing || existing.CityId !== input.cityId) {
    const city = await models.City.findOne({
      where: { Id: input.cityId },
      attributes: ['Id', 'AllowNewCinemaCreation'],
    });
    if (city && city.AllowNewCinemaCreation === false)
      throw fieldError('body.cityId', 'does not accept new cinemas', 'ref.closed');
  }

  // Brand and company are read with LOCK.HOLD even when unchanged: their locked checks (brand
  // moving company, company PAN change) run after their CAS and must see this cinema.
  if (input.brandId !== null && input.brandId !== undefined) {
    const brand = await models.Brand.findOne({
      where: withTenant(ctx, { Id: input.brandId, CompanyId: input.companyId }),
      attributes: ['Id'],
      ...LOCK.HOLD,
    });
    if (!brand) throw fieldError('body.brandId', 'does not belong to the selected company', 'ref.mismatch');
  }

  if (input.gstinOverride) {
    const state = await models.State.findOne({
      where: { Id: input.stateId },
      attributes: ['Id', 'GstStateCode'],
    });
    const company = await models.Company.findOne({
      where: withTenant(ctx, { Id: input.companyId }),
      attributes: ['Id', 'Pan'],
      ...LOCK.HOLD,
    });
    const problem = india.gstinProblem(input.gstinOverride, {
      state: state || {},
      pan: company ? company.Pan : null,
    });
    if (problem) throw fieldError('body.gstinOverride', problem.message, problem.type);
    // D144: a new choice is one of the company's active GSTINs in this state. One saved earlier stays valid, also
    // when it was never in that list. The lock on the company above makes the GST tab wait (assertNotChosen).
    const kept =
      existing &&
      existing.GstinOverride === input.gstinOverride &&
      existing.CompanyId === input.companyId &&
      existing.StateId === input.stateId;
    const listed =
      kept ||
      (await models.CompanyGst.findOne({
        where: withTenant(ctx, {
          CompanyId: input.companyId,
          StateId: input.stateId,
          Gstin: input.gstinOverride,
          IsActive: true,
        }),
        attributes: ['Id'],
      }));
    if (!listed)
      throw fieldError(
        'body.gstinOverride',
        "is not an active GSTIN of this company in this state; add it on the company's GST tab first",
        'ref.invalid',
      );
  }

  if ((input.latitude === null) !== (input.longitude === null))
    throw fieldError(
      input.latitude === null ? 'body.latitude' : 'body.longitude',
      'set both coordinates or neither',
      'any.required',
    );

  if (input.fssaiExpiresOn && !input.fssaiNumber)
    throw fieldError('body.fssaiNumber', 'is required when an FSSAI expiry date is set', 'any.required');
}

/**
 * D89, D105, D111: a show's UTC times come from the cinema's time zone and day start, and its tax from the
 * state, so none of them changes while the cinema has future shows; nor is it deactivated. Runs after the CAS;
 * saving a show reads the cinema with LOCK.HOLD, so whichever comes second waits and sees the other.
 */
async function showLocks(ctx, input, { op, existing }) {
  const what =
    op === 'deactivate'
      ? 'This cinema'
      : op === 'update' &&
        (input.stateId !== existing.StateId ||
          input.timeZoneId !== existing.TimeZoneId ||
          input.businessDayStartHour !== existing.BusinessDayStartHour) &&
        "The state, time zone and business hours can't change: this cinema";
  if (what) await assertNoFutureShows(ctx, { CinemaId: existing.Id }, what);
}

// For staff who only read cinemas for another module's screens: a GSTIN holds the company's PAN (N9).
const OWN_READERS_ONLY = [
  'gstinOverride',
  'fssaiNumber',
  'fssaiExpiresOn',
  'phone',
  'alternatePhone',
  'email',
  'remarks',
];

const CINEMA = defineMaster({
  key: 'cinemas',
  model: 'Cinema',
  entity: 'Cinema',
  plural: 'Cinemas',
  module: MODULES.Cinemas,
  // Those screens choose a cinema or show its name.
  readableWith: [
    MODULES.Screens,
    MODULES.Schedules,
    MODULES.Movies,
    MODULES.Tax,
    MODULES.Users,
    MODULES.Vouchers,
  ],
  present: (ctx, dto) =>
    holds(ctx, MODULES.Cinemas, ACTIONS.read)
      ? dto
      : { ...dto, ...Object.fromEntries(OWN_READERS_ONLY.map((k) => [k, null])) },
  defaultSort: 'name',
  fields: {
    companyId: ref('CompanyId', 'Company', 'tenant', { required: true, filter: true }),
    brandId: ref('BrandId', 'Brand', 'tenant', { filter: true }),
    code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
    erpCode: {
      column: 'ErpCode',
      schema: Joi.string()
        .trim()
        .max(50)
        .pattern(/^[\x21-\x7E]+$/, 'ASCII code (no spaces)'),
      search: true,
    },
    name: { column: 'Name', schema: f.name(150), required: true, search: true, sort: true },
    displayName: { column: 'DisplayName', schema: f.text(150) },
    cinemaTypeId: ref('CinemaTypeId', 'CinemaType', 'tenant', { filter: true }),
    cinemaTierId: ref('CinemaTierId', 'CinemaTier', 'global', { filter: true }),
    cinemaRatingId: ref('CinemaRatingId', 'CinemaGrade', 'global', { filter: true }),
    areaId: ref('AreaId', 'Area', 'tenant'),
    regionId: ref('RegionId', 'CinemaTerritory', 'global', { filter: true }),
    territoryId: ref('TerritoryId', 'Territory', 'tenant'),
    stateId: ref('StateId', 'State', 'global', { required: true, filter: true }),
    cityId: ref('CityId', 'City', 'global', { required: true, filter: true, sort: true }),
    addressLine1: { column: 'AddressLine1', schema: f.text(250).min(1), required: true },
    addressLine2: { column: 'AddressLine2', schema: f.text(250) },
    landmark: { column: 'Landmark', schema: f.text(150) },
    pincode: { column: 'Pincode', schema: f.pincode(), search: true },
    latitude: { column: 'Latitude', schema: Joi.number().min(-90).max(90).precision(7), type: 'decimal' },
    longitude: { column: 'Longitude', schema: Joi.number().min(-180).max(180).precision(7), type: 'decimal' },
    timeZoneId: ref('TimeZoneId', 'TimeZone', 'global', { required: true }),
    currencyId: ref('CurrencyId', 'Currency', 'global'),
    businessHoursId: ref('CinemaBusinessHoursId', 'CinemaBusinessHours', 'global', {
      derive: (id, input) => ({ BusinessDayStartHour: input.businessDayStartHour }),
    }),
    // The start hour of those business hours.
    businessDayStartHour: { column: 'BusinessDayStartHour', readOnly: true, openapiType: 'integer' },
    // G8/D83: customers see broken seats (seat blocks with reason BROKEN) as broken, not just taken.
    showBrokenSeatsOnline: {
      column: 'ShowBrokenSeatsOnline',
      schema: Joi.boolean(),
      default: false,
      type: 'boolean',
    },
    // What a new show at this cinema starts with (D124); each show can have its own.
    defaultTrailerMinutes: {
      column: 'DefaultTrailerMinutes',
      schema: Joi.number().integer().min(0).max(60),
      default: 0,
      type: 'integer',
    },
    // From the start of the show, negative = before it (D126).
    defaultBookingClosesMinutes: {
      column: 'DefaultBookingClosesMinutes',
      schema: Joi.number().integer().min(-1440).max(1440),
      default: -10,
      type: 'integer',
    },
    gstinOverride: {
      column: 'GstinOverride',
      schema: Joi.string().trim().uppercase().pattern(india.GSTIN, 'GSTIN'),
    },
    fssaiNumber: {
      column: 'FssaiNumber',
      schema: Joi.string().trim().pattern(india.FSSAI, '14-digit FSSAI number'),
    },
    fssaiExpiresOn: { column: 'FssaiExpiresOn', schema: f.isoDate(), type: 'date' },
    phone: { column: 'Phone', schema: f.phone() },
    alternatePhone: { column: 'AlternatePhone', schema: f.phone() },
    email: { column: 'Email', schema: f.email() },
    website: { column: 'Website', schema: f.url() },
    remarks: { column: 'Remarks', schema: f.text(500) },
  },
  unique: {
    UQ_Cinema_TenantId_Code: 'code',
    UQ_Cinema_TenantId_Name: 'name',
    UQ_Cinema_TenantId_ErpCode: 'erpCode',
  },
  scopeWhere: (ctx) => cinemaScope(ctx, 'Id'),
  canCreate: (ctx) => {
    if (ctx.cinemaIds !== null) throw new ForbiddenError('Only tenant-wide users can create cinemas.');
  },
  beforeWrite: cinemaRules,
  // Screens read their cinema with LOCK.HOLD, so this check (after the CAS) sees every one (R7).
  usedBy: [{ model: 'Screen', column: 'CinemaId', label: 'screen' }],
  lockedChecks: showLocks,
});

module.exports = { CINEMA, cinemaRules, tenantBusinessDayStart, TENANT_WIDE_FIELDS };
