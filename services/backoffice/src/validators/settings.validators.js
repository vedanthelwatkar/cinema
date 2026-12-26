'use strict';
// Joi schemas for /api/admin/settings.
const Joi = require('joi');
const { TENANT_SETTING_LIMITS: LIMITS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const whole = ({ min, max }, unit = 1) =>
  Joi.number()
    .integer()
    .min(min / unit)
    .max(max / unit)
    .required();

module.exports = {
  update: {
    body: {
      holdMinutes: whole(LIMITS.HOLD_TTL_SECONDS, 60),
      maxSeatsPerBooking: whole(LIMITS.MAX_SEATS_PER_BOOKING),
      maxHeldSeatsPerAddress: whole(LIMITS.MAX_HELD_SEATS_PER_ADDRESS),
      businessDayStartHour: whole(LIMITS.BUSINESS_DAY_START_HOUR),
      rowVersion: f.rowVersion(),
    },
  },
};
