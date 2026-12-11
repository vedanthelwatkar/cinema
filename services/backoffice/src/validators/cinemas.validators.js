'use strict';
// Cinema sub-resources (A68: schemas live in validators/, not in route files).
const Joi = require('joi');
const f = require('../masters/fields');

const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const time = () => Joi.string().pattern(HHMM, 'HH:MM (24h)');

const operatingHours = {
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    items: Joi.array()
      .items(
        Joi.object({
          dayOfWeek: Joi.number().integer().min(1).max(7).required().description('ISO weekday, 1 = Monday'),
          isClosed: Joi.boolean().default(false),
          opensAt: time().when('isClosed', {
            is: true,
            then: Joi.valid(null).default(null),
            otherwise: Joi.required(),
          }),
          closesAt: time()
            .when('isClosed', { is: true, then: Joi.valid(null).default(null), otherwise: Joi.required() })
            .invalid(Joi.ref('opensAt'))
            .messages({ 'any.invalid': '"closesAt" must differ from "opensAt"' }),
        }),
      )
      .max(7)
      .unique('dayOfWeek')
      .required(),
  },
};

module.exports = { operatingHours };
