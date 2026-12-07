'use strict';
// Global masters (no TenantId, no RLS; docs/database.md → Global vs tenant tables). Any signed-in
// staff user can read them (/api/admin/global-masters/<key>); only platform admins edit them
// (/api/admin/platform/masters/<key>, under withSystemContext, audited). Field lists follow the
// global-masters migration and D19.
const Joi = require('joi');
const { TIME_FORMATS, UOM_DIMENSIONS } = require('@cbp/common/constants');
const { ValidationError } = require('@cbp/common/errors');
const { defineMaster } = require('./defineMaster');
const f = require('./fields');

const g = (model) => ({ model, scope: 'global' });
const pattern = (re, label, max) => Joi.string().trim().max(max).pattern(re, label);
const upper = (re, label, max) => Joi.string().trim().uppercase().max(max).pattern(re, label);
const nm = (max) => ({ column: 'Name', schema: f.name(max), required: true, search: true, sort: true });
const sortOrder = { column: 'SortOrder', schema: f.sortOrder(), default: 0, sort: true };
const flag = (column, def) => ({ column, schema: Joi.boolean(), default: def, type: 'boolean' });
const ref = (column, model, extra = {}) => ({ column, schema: f.id(), ref: g(model), ...extra });
const effective = {
  remarks: { column: 'Remarks', schema: f.text(500) },
  effectiveFrom: { column: 'EffectiveFrom', schema: f.isoDate(), type: 'date' },
  effectiveTo: { column: 'EffectiveTo', schema: f.isoDate(), type: 'date' },
};

/** effectiveTo ≥ effectiveFrom (mirrors CK_<T>_EffectiveRange, but as a 400 on the field). */
function effectiveRange(ctx, input) {
  if (input.effectiveFrom && input.effectiveTo && input.effectiveTo < input.effectiveFrom)
    throw new ValidationError('Request validation failed.', [
      { path: 'body.effectiveTo', message: 'must be on or after effectiveFrom', type: 'date.range' },
    ]);
}

/**
 * The runtime must know the zone (catches typos such as "Asia/Kolkatta"). Node's ICU lists
 * legacy names (Asia/Calcutta) rather than current ones (D32), so the supported-values list
 * can't be used; legacy aliases therefore still pass and are the platform admin's call.
 */
function isCanonicalZone(name) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Tenants and cinemas store zone names: a zone's IANA name never changes once created. */
function ianaImmutable(ctx, input, { op, existing }) {
  // A new zone must be one the runtime knows (no typos such as "Asia/Kolkatta"), since the
  // name can't be corrected afterwards.
  if (op === 'create' && !isCanonicalZone(input.ianaName))
    throw new ValidationError('Request validation failed.', [
      { path: 'body.ianaName', message: 'must be a known IANA time zone name', type: 'any.invalid' },
    ]);
  if (op === 'update' && input.ianaName !== existing.IanaName)
    throw new ValidationError('Request validation failed.', [
      { path: 'body.ianaName', message: 'cannot change once created', type: 'any.immutable' },
    ]);
}

const GLOBAL_MASTERS = [
  defineMaster({
    key: 'currencies',
    model: 'Currency',
    entity: 'Currency',
    plural: 'Currencies',
    scope: 'global',
    defaultSort: 'code',
    fields: {
      code: {
        column: 'Code',
        schema: upper(/^[A-Z]{3}$/, 'ISO 4217 code', 3),
        required: true,
        search: true,
        sort: true,
      },
      name: nm(60),
      symbol: { column: 'Symbol', schema: Joi.string().trim().min(1).max(5), required: true },
      minorUnits: { column: 'MinorUnits', schema: Joi.number().integer().min(0).max(4), default: 2 },
    },
    unique: { UQ_Currency_Code: 'code' },
  }),
  defineMaster({
    key: 'time-zones',
    model: 'TimeZone',
    entity: 'TimeZone',
    plural: 'TimeZones',
    scope: 'global',
    defaultSort: 'ianaName',
    fields: {
      ianaName: {
        column: 'IanaName',
        schema: pattern(/^(UTC|[A-Z][A-Za-z_]+(\/[A-Z][A-Za-z0-9_+-]+){1,2})$/, 'IANA zone name', 64),
        required: true,
        search: true,
        sort: true,
      },
      displayName: { column: 'DisplayName', schema: f.name(100), required: true, search: true },
      utcOffsetMinutes: {
        column: 'UtcOffsetMinutes',
        schema: Joi.number().integer().min(-840).max(840),
        required: true,
        sort: true,
      },
    },
    unique: { UQ_TimeZone_IanaName: 'ianaName' },
    beforeWrite: ianaImmutable,
  }),
  defineMaster({
    key: 'languages',
    model: 'Language',
    entity: 'Language',
    plural: 'Languages',
    scope: 'global',
    defaultSort: 'name',
    fields: {
      code: {
        column: 'Code',
        schema: pattern(/^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/, 'ISO 639 code', 10),
        required: true,
        search: true,
        sort: true,
      },
      name: nm(60),
      nativeName: { column: 'NativeName', schema: f.text(60) },
    },
    unique: { UQ_Language_Code: 'code' },
  }),
  defineMaster({
    key: 'countries',
    model: 'Country',
    entity: 'Country',
    plural: 'Countries',
    scope: 'global',
    defaultSort: 'name',
    fields: {
      name: nm(100),
      iso2: {
        column: 'Iso2',
        schema: upper(/^[A-Z]{2}$/, 'ISO 3166 alpha-2', 2),
        required: true,
        search: true,
        sort: true,
      },
      iso3: {
        column: 'Iso3',
        schema: upper(/^[A-Z]{3}$/, 'ISO 3166 alpha-3', 3),
        required: true,
        search: true,
      },
      phoneCode: {
        column: 'PhoneCode',
        schema: pattern(/^\+[1-9][0-9]{0,3}$/, '+<digits>', 6),
        required: true,
      },
      nationality: { column: 'Nationality', schema: f.text(60) },
      currencyId: ref('CurrencyId', 'Currency'),
      timeZoneId: ref('TimeZoneId', 'TimeZone'),
      languageId: ref('LanguageId', 'Language'),
      dateFormat: {
        column: 'DateFormat',
        schema: Joi.string().valid('DD-MM-YYYY', 'MM-DD-YYYY', 'YYYY-MM-DD'),
        default: 'DD-MM-YYYY',
      },
      timeFormat: {
        column: 'TimeFormat',
        schema: Joi.string().valid(...Object.values(TIME_FORMATS)),
        default: '24H',
      },
      ...effective,
    },
    unique: { UQ_Country_Iso2: 'iso2', UQ_Country_Iso3: 'iso3', UQ_Country_Name: 'name' },
    beforeWrite: effectiveRange,
  }),
  defineMaster({
    key: 'states',
    model: 'State',
    entity: 'State',
    plural: 'States',
    scope: 'global',
    defaultSort: 'name',
    fields: {
      countryId: ref('CountryId', 'Country', { required: true, filter: true }),
      name: nm(100),
      code: {
        column: 'Code',
        schema: upper(/^[A-Z0-9]{1,10}$/, 'state code', 10),
        required: true,
        search: true,
        sort: true,
      },
      gstStateCode: {
        column: 'GstStateCode',
        schema: pattern(/^[0-9]{2}$/, 'two-digit GST state code', 2),
        filter: true,
      },
      isUnionTerritory: flag('IsUnionTerritory', false),
      timeZoneId: ref('TimeZoneId', 'TimeZone'),
      currencyId: ref('CurrencyId', 'Currency'),
      languageId: ref('LanguageId', 'Language'),
      gstApplicable: flag('GstApplicable', true),
      allowNewCityCreation: flag('AllowNewCityCreation', true),
      ...effective,
    },
    unique: { UQ_State_CountryId_Code: 'code', UQ_State_CountryId_Name: 'name' },
    beforeWrite: effectiveRange,
  }),
  defineMaster({
    key: 'cities',
    model: 'City',
    entity: 'City',
    plural: 'Cities',
    scope: 'global',
    defaultSort: 'name',
    fields: {
      stateId: ref('StateId', 'State', { required: true, filter: true }),
      name: nm(100),
      code: { column: 'Code', schema: upper(/^[A-Z0-9]{1,10}$/, 'city code', 10), search: true, sort: true },
      pincode: { column: 'Pincode', schema: f.pincode(), search: true },
      timeZoneId: ref('TimeZoneId', 'TimeZone'),
      isMajorCity: flag('IsMajorCity', false),
      allowNewCinemaCreation: flag('AllowNewCinemaCreation', true),
      ...effective,
    },
    unique: { UQ_City_StateId_Name: 'name' },
    beforeWrite: effectiveRange,
  }),
  defineMaster({
    key: 'genres',
    model: 'Genre',
    entity: 'Genre',
    plural: 'Genres',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: { name: nm(50), sortOrder },
    unique: { UQ_Genre_Name: 'name' },
  }),
  defineMaster({
    key: 'censor-ratings',
    model: 'CensorRating',
    entity: 'CensorRating',
    plural: 'CensorRatings',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      countryId: ref('CountryId', 'Country', { required: true, filter: true }),
      code: {
        column: 'Code',
        schema: upper(/^[A-Z0-9][A-Z0-9 +/-]{0,9}$/, 'rating code', 10),
        required: true,
        search: true,
        sort: true,
      },
      name: nm(60),
      minAge: { column: 'MinAge', schema: Joi.number().integer().min(0).max(21) },
      description: { column: 'Description', schema: f.text(300) },
      sortOrder,
    },
    unique: { UQ_CensorRating_CountryId_Code: 'code' },
  }),
  defineMaster({
    key: 'movie-formats',
    model: 'MovieFormat',
    entity: 'MovieFormat',
    plural: 'MovieFormats',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      code: { column: 'Code', schema: f.code(10), required: true, search: true, sort: true },
      name: nm(50),
      is3D: flag('Is3D', false),
      sortOrder,
    },
    unique: { UQ_MovieFormat_Code: 'code' },
  }),
  defineMaster({
    key: 'sound-formats',
    model: 'SoundFormat',
    entity: 'SoundFormat',
    plural: 'SoundFormats',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
      name: nm(50),
      sortOrder,
    },
    unique: { UQ_SoundFormat_Code: 'code' },
  }),
  defineMaster({
    key: 'units-of-measure',
    model: 'UnitOfMeasure',
    entity: 'UnitOfMeasure',
    plural: 'UnitsOfMeasure',
    scope: 'global',
    defaultSort: 'code',
    fields: {
      code: { column: 'Code', schema: f.code(10), required: true, search: true, sort: true },
      name: nm(50),
      dimension: {
        column: 'Dimension',
        schema: Joi.string().valid(...Object.values(UOM_DIMENSIONS)),
        required: true,
        filter: true,
        sort: true,
      },
      toBaseFactor: {
        column: 'ToBaseFactor',
        schema: Joi.number().integer().min(1).max(1000000),
        default: 1,
      },
      isBase: flag('IsBase', false),
    },
    unique: { UQ_UnitOfMeasure_Code: 'code' },
  }),
];

module.exports = { GLOBAL_MASTERS, effectiveRange, ianaImmutable, isCanonicalZone };
