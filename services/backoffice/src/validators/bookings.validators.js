'use strict';
// Joi schemas for /api/admin/bookings, /refunds and /payments.
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const { BOOKING_STATUS, REFUND_STATUS } = require('@cbp/common/constants');
const f = require('../masters/fields');

// Newest first; these lists have no other order.
const NEWEST = Object.freeze({ createdAt: 'CreatedAtUtc' });
const { page, pageSize } = listQuery(NEWEST, '-createdAt');
const params = { id: Joi.string().guid({ separator: '-', wrapper: false }).required() };
// The failed attempt the caller saw: a second click, or somebody else's decision meanwhile, changes nothing.
const attempt = (max) => Joi.number().integer().min(1).max(max).required();

module.exports = {
  searchBookings: {
    query: Joi.object({
      page,
      pageSize,
      // As it is stored with a booking: ten digits, no country code.
      mobile: Joi.string()
        .trim()
        .pattern(/^[6-9]\d{9}$/)
        .messages({ 'string.pattern.base': '{#label} must be a mobile number of 10 digits' }),
      bookingCode: Joi.string()
        .trim()
        .uppercase()
        .pattern(/^[0-9A-HJKMNP-TV-Z]{10}$/)
        .messages({ 'string.pattern.base': '{#label} must be a booking code of 10 letters and digits' }),
      showId: f.id(),
      status: Joi.string().valid(...Object.values(BOOKING_STATUS)),
    })
      .or('mobile', 'bookingCode', 'showId')
      .messages({ 'object.missing': 'Give a mobile number, a booking code or a show' }),
  },
  getBooking: { params },
  listRefunds: {
    query: {
      page,
      pageSize,
      status: Joi.string()
        .valid(...Object.values(REFUND_STATUS))
        .description('left out: the ones that need attention (failed, or five failed tries and still tried)'),
    },
  },
  retryRefund: { params, body: { attempt: attempt(32766) } },
  settleRefundOutside: {
    params,
    body: {
      attempt: attempt(32767),
      // One line that finds the payment again, for example a bank reference: not only signs.
      reference: f
        .name(100)
        .min(3)
        .pattern(/[\p{L}\p{N}]/u, 'letters or digits')
        .required()
        .description('how the money went back, e.g. the bank reference'),
    },
  },
  listPaymentsNeedingAttention: { query: { page, pageSize } },
};
