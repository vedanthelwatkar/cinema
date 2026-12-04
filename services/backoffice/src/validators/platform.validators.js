'use strict';
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const { TENANT_STATUS } = require('@cbp/common/constants');
const { timeZones } = require('@cbp/db/global-masters');

const TENANT_SORT = Object.freeze({ code: 'Code', name: 'Name', createdAt: 'CreatedAtUtc' });

// Exactly a name from the TimeZone master (seeded global masters). Intl alone is too loose: it
// accepts lower-case, legacy aliases ("Asia/Calcutta"), offsets and abbreviations.
const TIME_ZONES = timeZones.map((z) => z.IanaName);
const ianaZone = Joi.string()
  .max(64)
  .valid(...TIME_ZONES);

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
      name: Joi.string().trim().min(2).max(150).required(),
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
        name: Joi.string().trim().min(2).max(150).required(),
        password: Joi.string().min(1).max(200).required(),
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
