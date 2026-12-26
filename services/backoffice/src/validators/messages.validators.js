'use strict';
// Joi schemas for /api/admin/messages.
const Joi = require('joi');
const { MESSAGE_KINDS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const params = {
  kind: Joi.string()
    .valid(...Object.values(MESSAGE_KINDS))
    .required(),
};

module.exports = {
  update: { params, body: { enabled: Joi.boolean().strict().required() } },
  // Without a company: the first one.
  preview: { params, query: { companyId: f.id() } },
};
