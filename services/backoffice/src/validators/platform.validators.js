'use strict';
const Joi = require('joi');
const f = require('../masters/fields');
const { listQuery } = require('@cbp/common/pagination');
const { TENANT_STATUS } = require('@cbp/common/constants');

const TENANT_SORT = Object.freeze({ code: 'Code', name: 'Name', createdAt: 'CreatedAtUtc' });

// The shape of an IANA name here; the service then requires an active row of the TimeZone master
// with exactly this spelling (D32, R29), so zones added by platform admins are usable at once.
// Intl alone is too loose: it accepts lower-case, legacy aliases ("Asia/Calcutta"), offsets and
// abbreviations, none of which are master rows.
const ianaZone = Joi.string()
  .max(64)
  .pattern(/^(UTC|[A-Z][A-Za-z_]+(\/[A-Z][A-Za-z0-9_+-]*){1,2})$/, 'IANA time zone name');

const host = Joi.string()
  .trim()
  .lowercase()
  .max(253)
  .pattern(/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'hostname');

const hexColor = Joi.string().pattern(/^#[0-9A-Fa-f]{6}$/, 'hex colour');
const id = Joi.number().integer().min(1).max(2147483647).required();

module.exports = {
  TENANT_SORT,
  create: {
    body: {
      code: Joi.string()
        .trim()
        .lowercase()
        .pattern(/^[a-z0-9][a-z0-9-]{1,29}$/, 'code')
        .required(),
      name: f.name(150).min(2).required(),
      defaultTimeZone: ianaZone.default('Asia/Kolkata'),
      supportEmail: Joi.string().trim().lowercase().email({ tlds: false, allowUnicode: false }).max(254),
      primaryColor: hexColor,
      secondaryColor: hexColor,
      domains: Joi.array().items(host).max(10).unique().default([]),
      admin: Joi.object({
        email: Joi.string()
          .trim()
          .lowercase()
          .email({ tlds: false, allowUnicode: false })
          .max(254)
          .required(),
        name: f.name(150).min(2).required(),
        // A2.13: the first admin sets their own password through the invite; refuse one here
        // rather than drop it, so an old client doesn't think it was set.
        password: Joi.any()
          .forbidden()
          .messages({ 'any.unknown': '{#label} is not accepted: the admin is invited by email and sets it' }),
      }).required(),
    },
  },
  list: {
    query: {
      ...listQuery(TENANT_SORT, 'name'),
      q: Joi.string().trim().max(100).allow(''),
      status: Joi.string().valid(...Object.values(TENANT_STATUS)),
    },
  },
  get: { params: { id } },
};
