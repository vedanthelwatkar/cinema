'use strict';
// Global masters (no TenantId, no RLS; docs/database.md → Global vs tenant tables). Any signed-in
// staff user can read them (/api/admin/global-masters/<key>); only platform admins edit them
// (/api/admin/platform/masters/<key>, under withSystemContext, audited). Field lists follow the
// global-masters migration and D19.
const Joi = require('joi');
const {
  FILM_TERRITORY_TYPES,
  TIME_FORMATS,
  STATE_TYPES,
  UOM_DIMENSIONS,
  IANA_ZONE,
} = require('@cbp/common/constants');
const { ValidationError, ConflictError, CODES, fieldError } = require('@cbp/common/errors');
const { defineMaster, timeText } = require('./defineMaster');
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

const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** One city per name in a state, and a city can't be added to (or moved into) a state closed to new
 * cities (allowNewCityCreation). */
async function cityRules(ctx, input, { op, existing }) {
  effectiveRange(ctx, input);
  if (op !== 'create' && op !== 'update') return;
  const moved = !existing || existing.StateId !== input.stateId;
  if (!moved && sameName(existing.Name, input.name)) return;
  // Here, not at the top: reading the master definitions must not load the database package.
  const { getModels, Op, LOCK } = require('@cbp/db');
  // Update lock on the state, held to commit: two saves of the same new name run one after the other.
  const state = await getModels().State.findOne({
    where: { Id: input.stateId },
    attributes: ['Id', 'AllowNewCityCreation'],
    ...LOCK.UPDATE,
  });
  // The client's official list repeats 28 names within a state, so the database allows it; a person
  // adding a city twice is still a mistake. Rows already sharing a name can be edited.
  const twin = await getModels().City.findOne({
    where: {
      StateId: input.stateId,
      Name: input.name,
      ...(existing ? { Id: { [Op.ne]: existing.Id } } : {}),
    },
    attributes: ['Id', 'IsActive'],
    ...LOCK.COMMITTED,
  });
  if (twin)
    throw new ConflictError(
      CODES.DUPLICATE,
      twin.IsActive
        ? 'This name is already in use in this state.'
        : 'An inactive city in this state has this name. Activate that one instead.',
      { field: 'name' },
    );
  if (moved && state && state.AllowNewCityCreation === false)
    throw fieldError('body.stateId', 'does not accept new cities', 'ref.closed');
}

/** Paid somewhere: a mode that is neither online nor offline could never be used (CK_PaymentMode_Allowed). */
function paymentModeRules(ctx, input, { op, existing }) {
  if (op === 'activate' && !existing.AllowOnline && !existing.AllowOffline)
    throw new ConflictError(CODES.CONFLICT, 'Allow this payment mode online or offline first.');
  if ((op === 'create' || op === 'update') && !input.allowOnline && !input.allowOffline)
    throw fieldError('body.allowOnline', 'or allowOffline must be on', 'any.required');
}

/**
 * D102: every cinema on these business hours copied their start, and its shows are dated by it, so it can't
 * change under them. Runs after the compare-and-set; platform admins only, so it looks across companies.
 */
async function businessHoursLocks(ctx, input, { op, existing }) {
  if (op !== 'update' || timeText(existing.BusinessDayStartTime) === input.startTime) return;
  const { getModels, LOCK } = require('@cbp/db');
  const hit = await getModels().Cinema.findOne({
    where: { CinemaBusinessHoursId: existing.Id },
    attributes: ['Id'],
    // tenancy-check: allow shared row: does any company's cinema use these hours? Nothing of it is returned
    skipTenantCheck: 'platform:masters:business-hours:in-use',
    ...LOCK.COMMITTED,
  });
  if (hit) throw fieldError('body.startTime', 'cannot change while a cinema uses these hours', 'any.locked');
}

/**
 * A show adds the 3D extra to its prices by its format, so the flag can't change under a show (D111). Runs after
 * the compare-and-set; platform admins only, so it looks across companies.
 */
async function movieFormatLocks(ctx, input, { op, existing }) {
  if (op !== 'update' || Boolean(existing.Is3D) === Boolean(input.is3D)) return;
  const { getModels, LOCK } = require('@cbp/db');
  const hit = await getModels().Show.findOne({
    where: { MovieFormatId: existing.Id },
    attributes: ['Id'],
    // tenancy-check: allow shared row: does any company's show use this format? Nothing of it is returned
    skipTenantCheck: 'platform:masters:movie-formats:in-use',
    ...LOCK.COMMITTED,
  });
  if (hit) throw fieldError('body.is3D', 'cannot change once a show uses this format', 'any.locked');
}

/** The client's tax procedure finds its rates by this code, so it can't change under a film (D111). As above. */
async function languageLocks(ctx, input, { op, existing }) {
  if (op !== 'update' || existing.Code === input.code) return;
  const { getModels, LOCK } = require('@cbp/db');
  const hit = await getModels().MovieLanguage.findOne({
    where: { LanguageId: existing.Id },
    attributes: ['Id'],
    // tenancy-check: allow shared row: does any company's film use this language? Nothing of it is returned
    skipTenantCheck: 'platform:masters:languages:in-use',
    ...LOCK.COMMITTED,
  });
  if (hit) throw fieldError('body.code', 'cannot change once a film uses this language', 'any.locked');
}

/** Sales channels list modules by code (D102). */
function moduleRules(ctx, input, { op, existing }) {
  if (op === 'update' && input.code !== existing.Code)
    throw fieldError('body.code', 'cannot change once created', 'any.immutable');
}

/** A list with the client's shape (D101): name, code, description, unique on both. */
const sharedList = ({ key, model, plural, fields = {}, nameLength = 100, codeLength = 20, ...rest }) =>
  defineMaster({
    key,
    model,
    entity: model,
    plural,
    scope: 'global',
    defaultSort: 'name',
    fields: {
      name: nm(nameLength),
      code: {
        column: 'Code',
        schema: upper(/^[A-Z0-9_]+$/, 'letters, digits and _', codeLength),
        required: true,
        search: true,
        sort: true,
      },
      ...fields,
      description: { column: 'Description', schema: f.text(500) },
    },
    ...rest,
    unique: { [`UQ_${model}_Code`]: 'code', [`UQ_${model}_Name`]: 'name', ...rest.unique },
  });

const cityInUse = () =>
  fieldError('body.stateId', 'cannot change while a cinema or company uses this city', 'any.locked');

/**
 * Every GSTIN starts with its state's GST code and is checked again on each save, so changing the
 * code under existing GSTINs would leave records of every company that nobody can save. The tax of a
 * cinema's shows is found by the code too (D111). Runs after
 * the compare-and-set; platform admins only, so it looks across companies.
 */
async function stateLocks(ctx, input, { op, existing }) {
  if (op !== 'update' || !existing.GstStateCode || existing.GstStateCode === input.gstStateCode) return;
  const { getModels, Op, LOCK } = require('@cbp/db');
  const M = getModels();
  const uses = [
    [M.CompanyGst, {}],
    [M.Cinema, {}],
    [M.Distributor, { Gstin: { [Op.ne]: null } }],
  ];
  for (const [model, where] of uses) {
    const hit = await model.findOne({
      where: { StateId: existing.Id, ...where },
      attributes: ['Id'],
      // tenancy-check: allow shared state row: does any company's cinema or GSTIN use this code? Nothing of it is returned
      skipTenantCheck: 'platform:masters:states:gst-code-in-use',
      ...LOCK.COMMITTED,
    });
    if (hit)
      throw fieldError('body.gstStateCode', 'cannot change while a cinema or GSTIN uses it', 'any.locked');
  }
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
      name: nm(100),
      symbol: { column: 'Symbol', schema: f.name(10), required: true },
      minorUnits: {
        column: 'MinorUnits',
        schema: Joi.number().integer().min(0).max(4),
        default: 2,
        notNull: true,
      },
    },
    unique: { UQ_Currency_Code: 'code', UQ_Currency_Name: 'name' },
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
      displayName: { column: 'DisplayName', schema: f.name(150), required: true, search: true },
      abbreviation: {
        column: 'Abbreviation',
        schema: Joi.string()
          .trim()
          .min(1)
          .max(10)
          .pattern(/^[A-Za-z0-9+:-]+$/, 'zone abbreviation'),
        required: true,
      },
      windowsZoneId: { column: 'WindowsZoneId', schema: f.name(100), required: true },
      utcOffsetMinutes: {
        column: 'UtcOffsetMinutes',
        schema: Joi.number().integer().min(-720).max(840),
        required: true,
        sort: true,
      },
    },
    unique: { UQ_TimeZone_IanaName: 'ianaName', UQ_TimeZone_Name: 'displayName' },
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
    lockedChecks: languageLocks,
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
        schema: pattern(/^\+[1-9][0-9]{0,2}$/, '+<digits>', 10),
        required: true,
      },
      nationality: { column: 'Nationality', schema: f.text(60) },
      currencyId: ref('CurrencyId', 'Currency', { required: true }),
      timeZoneId: ref('TimeZoneId', 'TimeZone', { required: true }),
      languageId: ref('LanguageId', 'Language'),
      dateFormat: {
        column: 'DateFormat',
        schema: Joi.string().valid('DD-MM-YYYY', 'MM-DD-YYYY', 'YYYY-MM-DD'),
        default: 'DD-MM-YYYY',
        notNull: true,
      },
      timeFormat: {
        column: 'TimeFormat',
        schema: Joi.string().valid(...Object.values(TIME_FORMATS)),
        default: '24H',
        notNull: true,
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
        schema: pattern(/^(0[1-9]|[12][0-9]|3[0-8]|9[79])$/, 'GST state code (01-38, 97 or 99)', 2),
        filter: true,
      },
      lgdStateCode: { column: 'LgdStateCode', schema: Joi.number().integer().min(1).max(2147483647) },
      stateType: {
        column: 'StateType',
        schema: Joi.string().valid(...Object.values(STATE_TYPES)),
        default: STATE_TYPES.STATE,
        notNull: true,
        filter: true,
      },
      timeZoneId: ref('TimeZoneId', 'TimeZone'),
      currencyId: ref('CurrencyId', 'Currency'),
      languageId: ref('LanguageId', 'Language'),
      gstApplicable: flag('GstApplicable', true),
      allowNewCityCreation: flag('AllowNewCityCreation', true),
      ...effective,
    },
    unique: {
      UQ_State_CountryId_Code: 'code',
      UQ_State_CountryId_Name: 'name',
      UQ_State_CountryId_GSTStateCode: 'gstStateCode',
      UQ_State_CountryId_LGDStateCode: 'lgdStateCode',
    },
    beforeWrite: effectiveRange,
    lockedChecks: stateLocks,
  }),
  defineMaster({
    key: 'cities',
    model: 'City',
    entity: 'City',
    plural: 'Cities',
    scope: 'global',
    // about 5,000 rows: lists of other records ask for the names they show (D103)
    listByIds: true,
    defaultSort: 'name',
    fields: {
      stateId: ref('StateId', 'State', { required: true, filter: true }),
      name: nm(150),
      code: { column: 'Code', schema: upper(/^[A-Z0-9]{1,20}$/, 'city code', 20), search: true, sort: true },
      lgdLocalBodyCode: {
        column: 'LgdLocalBodyCode',
        schema: Joi.number().integer().min(1).max(2147483647),
      },
      lgdLocalBodyTypeCode: {
        column: 'LgdLocalBodyTypeCode',
        schema: Joi.number().integer().min(1).max(2147483647),
      },
      census2011Code: { column: 'Census2011Code', schema: pattern(/^[0-9]+$/, 'digits', 20) },
      pincode: { column: 'Pincode', schema: f.pincode(), search: true },
      timeZoneId: ref('TimeZoneId', 'TimeZone'),
      isMajorCity: flag('IsMajorCity', false),
      allowNewCinemaCreation: flag('AllowNewCinemaCreation', true),
      ...effective,
    },
    unique: { UQ_City_StateId_CityCode: 'code', UQ_City_LGDLocalBodyCode: 'lgdLocalBodyCode' },
    beforeWrite: cityRules,
    // the composite keys (state, city) of the rows that use it
    foreignKeys: {
      FK_Cinema_StateCity: cityInUse,
      FK_Company_RegStateCity: cityInUse,
      FK_Company_CommStateCity: cityInUse,
    },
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
    lockedChecks: movieFormatLocks,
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
  sharedList({ key: 'cinema-tiers', model: 'CinemaTier', plural: 'CinemaTiers' }),
  sharedList({
    key: 'cinema-grades',
    model: 'CinemaGrade',
    plural: 'CinemaGrades',
    nameLength: 50,
    codeLength: 10,
    defaultSort: 'displayOrder',
    fields: {
      displayOrder: {
        column: 'DisplayOrder',
        schema: Joi.number().integer().min(1).max(32767),
        required: true,
        sort: true,
      },
    },
    unique: { UQ_CinemaGrade_DisplayOrder: 'displayOrder' },
  }),
  sharedList({ key: 'cinema-territories', model: 'CinemaTerritory', plural: 'CinemaTerritories' }),
  sharedList({
    key: 'film-territories',
    model: 'FilmTerritory',
    plural: 'FilmTerritories',
    fields: {
      territoryType: {
        column: 'FilmTerritoryType',
        schema: Joi.string().valid(...Object.values(FILM_TERRITORY_TYPES)),
        default: FILM_TERRITORY_TYPES.CIRCUIT,
        notNull: true,
        filter: true,
        sort: true,
      },
    },
  }),
  sharedList({
    key: 'payment-modes',
    model: 'PaymentMode',
    plural: 'PaymentModes',
    fields: {
      allowOnline: { ...flag('AllowOnline', false), filter: true },
      allowOffline: { ...flag('AllowOffline', false), filter: true },
      requiresReferenceNumber: flag('RequiresReferenceNumber', false),
      requiresGateway: flag('RequiresGateway', false),
    },
    beforeWrite: paymentModeRules,
  }),
  sharedList({
    key: 'business-hours',
    model: 'CinemaBusinessHours',
    plural: 'CinemaBusinessHoursList',
    defaultSort: 'startTime',
    fields: {
      startTime: {
        column: 'BusinessDayStartTime',
        schema: Joi.string().pattern(/^([01][0-9]|2[0-3]):00$/, 'a whole hour, HH:00'),
        required: true,
        sort: true,
        type: 'time',
      },
      defaultIntervalMinutes: {
        column: 'DefaultIntervalMinutes',
        schema: Joi.number().integer().min(1).max(1440),
        default: 15,
        notNull: true,
      },
    },
    lockedChecks: businessHoursLocks,
  }),
  sharedList({
    key: 'modules',
    model: 'Module',
    plural: 'Modules',
    codeLength: 30,
    defaultSort: 'displayOrder',
    fields: {
      displayOrder: {
        column: 'DisplayOrder',
        schema: Joi.number().integer().min(1).max(32767),
        required: true,
        sort: true,
      },
      isSalesModule: { ...flag('IsSalesModule', false), filter: true },
    },
    unique: { UQ_Module_DisplayOrder: 'displayOrder' },
    beforeWrite: moduleRules,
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
        notNull: true,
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
