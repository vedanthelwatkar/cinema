'use strict';
// Joi schemas for /api/admin/vouchers. What belongs together (a percentage needs its percent, a shared code its code) is
// checked by the service, field by field.
const Joi = require('joi');
const { VOUCHER_CODE_TYPES, VOUCHER_DISCOUNT_TYPES } = require('@cbp/common/constants');
const { listQuery } = require('@cbp/common/pagination');
const f = require('../masters/fields');

const params = { id: f.id().required() };
const VOUCHER_SORT = Object.freeze({
  createdAt: 'CreatedAtUtc',
  name: 'Name',
  validTo: 'ValidToUtc',
  id: 'Id',
});
// Of one voucher, over all the times codes were made for it: a download stays one small file.
const MAX_CODES = 5000;
const MAX_USES = 1000000;

const amount = () => f.paise().min(1).allow(null).default(null);
const limit = () => Joi.number().integer().min(1).max(MAX_USES).allow(null).default(null);
const ids = () => Joi.array().items(f.id()).max(200).unique().default([]);
/** Capitals, digits and hyphens: what a customer can type on any phone. */
const codeText = (min, max) =>
  Joi.string()
    .trim()
    .uppercase()
    .min(min)
    .max(max)
    // Never a hyphen first: a spreadsheet would take the code for a formula.
    .pattern(/^[A-Z0-9][A-Z0-9-]*$/)
    .messages({
      'string.pattern.base':
        '{#label} may only have letters, digits and hyphens, and starts with a letter or digit',
    });
const codeCount = () => Joi.number().integer().min(1).max(MAX_CODES);
const codePrefix = () => codeText(1, 10).allow(null).default(null);

const rules = {
  name: f.name(150).required(),
  discountType: Joi.string()
    .valid(...Object.values(VOUCHER_DISCOUNT_TYPES))
    .required(),
  valuePaise: amount(),
  percentBps: Joi.number().integer().min(1).max(10000).allow(null).default(null),
  maxDiscountPaise: amount(),
  minOrderPaise: amount(),
  validFromUtc: f.utc().required(),
  validToUtc: f.utc().required(),
  usesPerCode: limit(),
  perCustomerLimit: limit(),
  cinemaIds: ids(),
  movieIds: ids(),
  seatCategoryIds: ids(),
};

/** A change says every rule: one that was left out would otherwise be taken off the voucher without a word. */
const everyRule = Object.fromEntries(Object.entries(rules).map(([key, schema]) => [key, schema.required()]));

module.exports = {
  VOUCHER_SORT,
  MAX_CODES,
  list: {
    query: {
      ...listQuery(VOUCHER_SORT, '-createdAt'),
      q: Joi.string().trim().max(150),
      isActive: Joi.boolean(),
    },
  },
  get: { params },
  create: {
    body: {
      ...rules,
      codeType: Joi.string()
        .valid(...Object.values(VOUCHER_CODE_TYPES))
        .required(),
      code: codeText(3, 30).allow(null).default(null),
      codeCount: codeCount().allow(null).default(null),
      codePrefix: codePrefix(),
    },
  },
  update: { params, body: { rowVersion: f.rowVersion(), ...everyRule } },
  addCodes: {
    params,
    body: { rowVersion: f.rowVersion(), codeCount: codeCount().required(), codePrefix: codePrefix() },
  },
  toggle: { params, body: { rowVersion: f.rowVersion() } },
  usage: {
    params,
    query: {
      page: listQuery(VOUCHER_SORT, 'id').page,
      pageSize: listQuery(VOUCHER_SORT, 'id').pageSize,
    },
  },
};
