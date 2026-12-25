'use strict';
// Joi schemas for /api/admin/payment-accounts.
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const f = require('../masters/fields');

const params = { id: f.id().required() };
const ACCOUNT_SORT = Object.freeze({ createdAt: 'CreatedAtUtc', id: 'Id' });
// As the gateway's dashboard shows them; copied with a space or a line break at the end they would never work.
// The message is our own: Joi's would repeat the key.
const key = (max) =>
  Joi.string()
    .trim()
    .max(max)
    .pattern(/^[\x21-\x7e]+$/)
    .messages({ 'string.pattern.base': '{#label} may only have letters, digits and signs, without spaces' })
    .required();

module.exports = {
  ACCOUNT_SORT,
  list: { query: { ...listQuery(ACCOUNT_SORT, '-createdAt'), companyId: f.id(), isActive: Joi.boolean() } },
  get: { params },
  create: {
    body: {
      // null = every company without an account of its own; it has to be said, never left out by mistake
      companyId: f.id().allow(null).required(),
      // It is shown and audited, so a secret key put here by mistake is refused.
      appId: key(100)
        .invalid(Joi.ref('secretKey'))
        .pattern(/^cfsk_/i, { invert: true })
        .messages({
          'any.invalid': '{#label} is the secret key; the App ID is another value',
          'string.pattern.invert.base': '{#label} is a secret key; the App ID is another value',
        }),
      secretKey: key(200),
    },
  },
  changeKey: { params, body: { rowVersion: f.rowVersion(), secretKey: key(200) } },
  toggle: { params, body: { rowVersion: f.rowVersion() } },
};
