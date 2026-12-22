'use strict';
// Global masters (no TenantId, no RLS; docs/database.md → Global vs tenant tables). Any signed-in
// staff user can read them (/api/admin/global-masters/<key>); only platform admins edit them
// (/api/admin/platform/masters/<key>, under withSystemContext, audited). Field lists follow the
// global-masters migration and D19.
const Joi = require('joi');
const { TIME_FORMATS, UOM_DIMENSIONS, IANA_ZONE } = require('@cbp/common/constants');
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

/** A city can't be added to (or moved into) a state closed to new cities (allowNewCityCreation). */
async function cityRules(ctx, input, { op, existing }) {
  effectiveRange(ctx, input);
  if ((op !== 'create' && op !== 'update') || (existing && existing.StateId === input.stateId)) return;
  // Here, not at the top: reading the master definitions must not load the database package.
  const { getModels } = require('@cbp/db');
  const state = await getModels().State.findOne({
    where: { Id: input.stateId },
    attributes: ['Id', 'AllowNewCityCreation'],
  });
  if (state && state.AllowNewCityCreation === false)
    throw new ValidationError('Request validation failed.', [
      { path: 'body.stateId', message: 'does not accept new cities', type: 'ref.closed' },
    ]);
}

/** effectiveTo ≥ effectiveFrom (mirrors CK_<T>_EffectiveRange, but as a 400 on the field). */
function effectiveRange(ctx, input) {
  if (input.effectiveFrom && input.effectiveTo && input.effectiveTo < input.effectiveFrom)
    throw new ValidationError('Request validation failed.', [
      { path: 'body.effectiveTo', message: 'must be on or after effectiveFrom', type: 'date.range' },
    ]);
}

/**
 * ICU (and so Node's Intl) keeps a few renamed zones under their old names, so Intl alone can't
 * tell "Asia/Calcutta" (an IANA alias) from "Asia/Kolkata" (the IANA name). Fixed list: legacy
 * name → current IANA name, from tzdata 2025 vs ICU 78, plus renames older ICU builds still
 * report. Only renames belong here; every other alias is caught by Intl resolving it elsewhere.
 */
const ICU_LEGACY = Object.freeze({
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'America/Godthab': 'America/Nuuk',
  'Pacific/Truk': 'Pacific/Chuuk',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Louisville': 'America/Kentucky/Louisville',
});

function resolveZone(name) {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * Canonical IANA zone check (D32): the runtime must know the name (no typos such as
 * "Asia/Kolkatta") and it must not be an alias ("Asia/Calcutta", "US/Eastern").
 * @returns {{ ok: true } | { ok: false, use?: string }} `use` = the canonical name to suggest
 */
function canonicalZone(name) {
  const legacy = (n) => (Object.hasOwn(ICU_LEGACY, n) ? ICU_LEGACY[n] : undefined); // own keys only (A27)
  if (legacy(name)) return { ok: false, use: legacy(name) };
  const resolved = resolveZone(name);
  if (!resolved) return { ok: false };
  if (resolved === name || legacy(resolved) === name) return { ok: true };
  return { ok: false, use: legacy(resolved) || resolved };
}
const isCanonicalZone = (name) => canonicalZone(name).ok;

/** Tenants and cinemas store zone names: a zone's IANA name never changes once created. */
function ianaImmutable(ctx, input, { op, existing }) {
  // A new zone must be one the runtime knows (no typos such as "Asia/Kolkatta"), since the
  // name can't be corrected afterwards.
  if (op === 'create') {
    const zone = canonicalZone(input.ianaName);
    if (!zone.ok)
      throw new ValidationError('Request validation failed.', [
        {
          path: 'body.ianaName',
          message: zone.use
            ? `is an alias; use the canonical IANA name ${zone.use}`
            : 'must be a known IANA time zone name',
          type: zone.use ? 'zone.alias' : 'any.invalid',
        },
      ]);
  }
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
        schema: pattern(IANA_ZONE, 'IANA zone name', 64),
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
    beforeWrite: cityRules,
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
    key: 'projection-types',
    model: 'ProjectionType',
    entity: 'ProjectionType',
    plural: 'ProjectionTypes',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
      name: nm(50),
      sortOrder,
    },
    unique: { UQ_ProjectionType_Code: 'code', UQ_ProjectionType_Name: 'name' },
  }),
  defineMaster({
    key: 'film-industries',
    model: 'FilmIndustry',
    entity: 'FilmIndustry',
    plural: 'FilmIndustries',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
      name: nm(50),
      sortOrder,
    },
    unique: { UQ_FilmIndustry_Code: 'code', UQ_FilmIndustry_Name: 'name' },
  }),
  defineMaster({
    key: 'banks',
    model: 'Bank',
    entity: 'Bank',
    plural: 'Banks',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
      name: nm(100),
      ifscPrefix: { column: 'IfscPrefix', schema: upper(/^[A-Z]{4}$/, 'IFSC bank prefix', 4) },
      sortOrder,
    },
    unique: { UQ_Bank_Code: 'code', UQ_Bank_Name: 'name' },
  }),
  defineMaster({
    key: 'payment-gateways',
    model: 'PaymentGateway',
    entity: 'PaymentGateway',
    plural: 'PaymentGateways',
    scope: 'global',
    defaultSort: 'sortOrder',
    fields: {
      code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
      name: nm(50),
      sortOrder,
    },
    unique: { UQ_PaymentGateway_Code: 'code', UQ_PaymentGateway_Name: 'name' },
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

module.exports = {
  GLOBAL_MASTERS,
  effectiveRange,
  ianaImmutable,
  isCanonicalZone,
  canonicalZone,
  ICU_LEGACY,
};
