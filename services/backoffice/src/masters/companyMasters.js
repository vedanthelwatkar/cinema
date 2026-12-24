'use strict';
// Company (legal entity) and Brand on the generic master pattern (mockups Company1/2, Brand1/2).
// Company's GST registrations, contacts and documents are sub-resources
// (services/company.service.js), each saved in its own transaction like a mockup tab.
const Joi = require('joi');
const { fieldError, NotFoundError } = require('@cbp/common/errors');
const { getModels, withTenant, Op, LOCK } = require('@cbp/db');
const { COMPANY_TYPES, MODULES, ACTIONS } = require('@cbp/common/constants');
const { assertOwnUploadPath } = require('@cbp/common/upload');
const india = require('@cbp/common/india');
const { defineMaster } = require('./defineMaster');
const f = require('./fields');
const { assertTenantWide } = require('../services/tenantWide');
const { maskTail } = require('../services/mask');
const { holds } = require('@cbp/common/auth/middleware');

const upper = (re, label, max) => Joi.string().trim().uppercase().max(max).pattern(re, label);
const ref = (column, model, scope, extra = {}) => ({
  column,
  schema: f.id(),
  ref: { model, scope },
  ...extra,
});

/** Stored image path on the record: own tenant, right entity, an image variant (else 404, D29). */
function assertOwnImage(ctx, rel, entity) {
  const parsed = assertOwnUploadPath(ctx, rel, entity);
  if (!parsed.variant) throw new NotFoundError(); // a PDF where an image belongs
  return parsed;
}

/** cityId must belong to stateId (one query); a city without its state is refused. */
async function assertCityInState(ctx, input, cityKey, stateKey) {
  const cityId = input[cityKey];
  if (cityId === null || cityId === undefined) return;
  if (input[stateKey] === null || input[stateKey] === undefined)
    throw fieldError(`body.${stateKey}`, 'is required when a city is set', 'any.required');
  const { City } = getModels();
  const city = await City.findOne({ where: { Id: cityId, StateId: input[stateKey] }, attributes: ['Id'] });
  if (!city) throw fieldError(`body.${cityKey}`, 'does not belong to the selected state', 'ref.mismatch');
}

const ADDRESS = ['AddressLine1', 'AddressLine2', 'StateId', 'CityId', 'Pincode'];
const camel = (s) => s[0].toLowerCase() + s.slice(1);

/** F10 (D89): a company's PAN, GSTINs and address feed the tax of every cinema it operates. */
const assertCompanyTenantWide = (ctx) => assertTenantWide(ctx, 'A company covers every cinema it operates');

async function companyRules(ctx, input, { op, existing }) {
  assertCompanyTenantWide(ctx); // every write, activate and deactivate too; after the 404 lookup
  if (op !== 'create' && op !== 'update') return;
  if (input.cin) {
    const ok = input.companyType === COMPANY_TYPES.LLP ? india.isLlpin(input.cin) : india.isCin(input.cin);
    if (!ok)
      throw fieldError(
        'body.cin',
        input.companyType === COMPANY_TYPES.LLP
          ? 'must be an LLPIN (AAA-9999)'
          : 'must be a 21-character CIN',
      );
  }
  if (input.logoPath && (!existing || existing.LogoPath !== input.logoPath))
    assertOwnImage(ctx, input.logoPath, 'company-logo');
  if (input.commSameAsRegistered) {
    for (const col of ADDRESS) input[camel(`comm${col}`)] = input[camel(`reg${col}`)];
  }
  await assertCityInState(ctx, input, 'regCityId', 'regStateId');
  if (!input.commSameAsRegistered) await assertCityInState(ctx, input, 'commCityId', 'commStateId');
}

/**
 * PAN lock (lockedChecks: after the CAS, locking reads). Every GSTIN embeds the PAN: changing it
 * would orphan the company's registrations and any cinema GSTIN override (which must carry the
 * operating company's PAN). Cinema writes read the company with LOCK.HOLD, GST tab saves CAS the
 * company's RowVersion, so neither can slip in between.
 */
async function companyLocks(ctx, input, { op, existing }) {
  if (op !== 'update' || existing.Pan === input.pan) return;
  const { CompanyGst, Cinema } = getModels();
  const gst = await CompanyGst.findOne({
    where: withTenant(ctx, { CompanyId: existing.Id }),
    attributes: ['Id'],
    ...LOCK.COMMITTED,
  });
  const cinema = gst
    ? null
    : await Cinema.findOne({
        where: withTenant(ctx, { CompanyId: existing.Id, GstinOverride: { [Op.ne]: null } }),
        attributes: ['Id'],
        ...LOCK.COMMITTED,
      });
  if (gst || cinema)
    throw fieldError(
      'body.pan',
      'cannot change while GST registrations or cinema GSTIN overrides use it; remove them first',
      'any.locked',
    );
}

const addressFields = (prefix, Prefix) => ({
  [`${prefix}AddressLine1`]: { column: `${Prefix}AddressLine1`, schema: f.text(200) },
  [`${prefix}AddressLine2`]: { column: `${Prefix}AddressLine2`, schema: f.text(200) },
  [`${prefix}StateId`]: ref(`${Prefix}StateId`, 'State', 'global'),
  [`${prefix}CityId`]: ref(`${Prefix}CityId`, 'City', 'global'),
  [`${prefix}Pincode`]: { column: `${Prefix}Pincode`, schema: f.pincode() },
});

const COMPANY = defineMaster({
  key: 'companies',
  model: 'Company',
  entity: 'Company',
  plural: 'Companies',
  defaultSort: 'name',
  fields: {
    name: { column: 'Name', schema: f.name(150), required: true, search: true, sort: true },
    shortName: { column: 'ShortName', schema: f.name(50), required: true, search: true },
    companyType: {
      column: 'CompanyType',
      schema: Joi.string().valid(...Object.values(COMPANY_TYPES)),
      required: true,
      filter: true,
    },
    pan: { column: 'Pan', schema: upper(india.PAN, 'PAN (AAAAA9999A)', 10), required: true, search: true },
    cin: { column: 'Cin', schema: Joi.string().trim().uppercase().max(21), search: true },
    tan: { column: 'Tan', schema: upper(india.TAN, 'TAN (AAAA99999A)', 10) },
    fssaiNumber: {
      column: 'FssaiNumber',
      schema: Joi.string().trim().pattern(india.FSSAI, '14-digit FSSAI number'),
    },
    incorporatedOn: { column: 'IncorporatedOn', schema: f.isoDate(), type: 'date' },
    logoPath: { column: 'LogoPath', schema: Joi.string().max(200) },
    currencyId: ref('CurrencyId', 'Currency', 'global'),
    timeZoneId: ref('TimeZoneId', 'TimeZone', 'global'),
    ...addressFields('reg', 'Reg'),
    commSameAsRegistered: {
      column: 'CommSameAsRegistered',
      schema: Joi.boolean(),
      default: true,
      type: 'boolean',
    },
    ...addressFields('comm', 'Comm'),
    businessGroup: { column: 'BusinessGroup', schema: f.text(150) },
    industryType: { column: 'IndustryType', schema: f.text(100) },
    yearEstablished: { column: 'YearEstablished', schema: Joi.number().integer().min(1800).max(2100) },
    employeeCount: { column: 'EmployeeCount', schema: Joi.number().integer().min(0).max(10000000) },
    website: { column: 'Website', schema: f.url() },
    primaryActivity: { column: 'PrimaryActivity', schema: f.text(200) },
    remarks: { column: 'Remarks', schema: f.text(500) },
  },
  // N9: staff who only read masters see the end of the PAN. (A GSTIN contains the PAN, but it is
  // printed on every invoice.)
  present: (ctx, dto) =>
    holds(ctx, MODULES.Masters, ACTIONS.edit) ? dto : { ...dto, pan: maskTail(dto.pan) },
  canSearch: (ctx, column) => column !== 'Pan' || holds(ctx, MODULES.Masters, ACTIONS.edit),
  unique: { UQ_Company_TenantId_Name: 'name', UQ_Company_TenantId_Pan: 'pan' },
  files: { logoPath: 'company-logo' },
  usedBy: [
    { model: 'Brand', column: 'CompanyId', label: 'brand' },
    { model: 'Cinema', column: 'CompanyId', label: 'cinema' },
  ],
  beforeWrite: companyRules,
  lockedChecks: companyLocks,
});

const brandInUse = () =>
  fieldError('body.companyId', 'cannot change while cinemas use this brand', 'any.locked');

/** Cinemas reference (TenantId, CompanyId, BrandId): is any cinema on this brand? */
async function brandHasCinema(ctx, brandId) {
  const cinema = await getModels().Cinema.findOne({
    where: withTenant(ctx, { BrandId: brandId }),
    attributes: ['Id'],
    ...LOCK.COMMITTED,
  });
  return Boolean(cinema);
}

async function brandRules(ctx, input, { op, existing }) {
  assertTenantWide(ctx, 'A brand belongs to every cinema that uses it'); // D105: every write, as for a company
  if (op !== 'create' && op !== 'update') return;
  if (input.logoPath && (!existing || existing.LogoPath !== input.logoPath))
    assertOwnImage(ctx, input.logoPath, 'brand');
  // Before the update (R6): FK_Cinema_Brand would refuse the UPDATE itself, so the check after
  // the CAS (brandLocks) is never reached while a committed cinema uses the brand.
  if (op === 'update' && existing.CompanyId !== input.companyId && (await brandHasCinema(ctx, existing.Id)))
    throw brandInUse();
}

/**
 * After the CAS with a locking read: a cinema written concurrently (cinema writes read the brand
 * with LOCK.HOLD) is seen here or blocked; one that still slips past is refused by
 * FK_Cinema_Brand, mapped to the same 400 (foreignKeys).
 */
async function brandLocks(ctx, input, { op, existing }) {
  if (op !== 'update' || existing.CompanyId === input.companyId) return;
  if (await brandHasCinema(ctx, existing.Id)) throw brandInUse();
}

const BRAND = defineMaster({
  key: 'brands',
  model: 'Brand',
  entity: 'Brand',
  plural: 'Brands',
  defaultSort: 'name',
  fields: {
    companyId: ref('CompanyId', 'Company', 'tenant', { required: true, filter: true }),
    name: { column: 'Name', schema: f.name(100), required: true, search: true, sort: true },
    shortName: { column: 'ShortName', schema: f.text(50) },
    code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
    logoPath: { column: 'LogoPath', schema: Joi.string().max(200) },
    primaryColor: { column: 'PrimaryColor', schema: f.hexColor() },
    secondaryColor: { column: 'SecondaryColor', schema: f.hexColor() },
    textColor: { column: 'TextColor', schema: f.hexColor() },
    tagLine: { column: 'TagLine', schema: f.text(150) },
    website: { column: 'Website', schema: f.url() },
    supportEmail: { column: 'SupportEmail', schema: f.email() },
    supportPhone: { column: 'SupportPhone', schema: f.phone() },
    remarks: { column: 'Remarks', schema: f.text(500) },
  },
  unique: { UQ_Brand_TenantId_Code: 'code', UQ_Brand_TenantId_Name: 'name' },
  files: { logoPath: 'brand' },
  usedBy: [{ model: 'Cinema', column: 'BrandId', label: 'cinema' }],
  beforeWrite: brandRules,
  lockedChecks: brandLocks,
  foreignKeys: { FK_Cinema_Brand: brandInUse },
});

module.exports = {
  COMPANY,
  BRAND,
  assertCompanyTenantWide,
  assertOwnImage,
  assertCityInState,
  companyRules,
  companyLocks,
  brandLocks,
};
