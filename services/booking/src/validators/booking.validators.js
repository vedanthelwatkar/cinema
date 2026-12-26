'use strict';
const Joi = require('joi');
const { DEFAULT_PAGE_SIZE } = require('@cbp/common/pagination');

const MAX_INT = 2147483647;
// Smaller than other lists: anyone may ask, and the free seats of every show on the page are counted.
const MAX_SHOWS_PER_PAGE = 50;
const id = Joi.number().integer().min(1).max(MAX_INT);
// The years the back office accepts for a show (D48a); SQL Server's date sums fail near years 1 and 9999.
const MIN_DATE = '1900-01-01';
const MAX_DATE = '2099-12-31';
const showId = { showId: id.required() };
const publicId = Joi.string().guid({ separator: '-', wrapper: false }).required();

module.exports = {
  listShows: {
    query: Joi.object({
      cinemaId: id,
      movieId: id,
      date: Joi.string()
        .pattern(/^\d{4}-\d{2}-\d{2}$/)
        .custom((v, helpers) => {
          const d = new Date(`${v}T00:00:00Z`);
          const real = !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
          return real && v >= MIN_DATE && v <= MAX_DATE ? v : helpers.error('any.invalid');
        })
        .required(),
      // A company has far fewer than 100 pages of shows on one day.
      page: Joi.number().integer().min(1).max(100).default(1),
      pageSize: Joi.number().integer().min(1).max(MAX_SHOWS_PER_PAGE).default(DEFAULT_PAGE_SIZE),
    }).or('cinemaId', 'movieId'),
  },
  oneShow: { params: showId },
  oneHold: { params: { holdId: publicId } },
  applyVoucher: {
    params: { holdId: publicId },
    // The code only: the discount is the server's (docs/booking-engine.md → Vouchers).
    body: {
      code: Joi.string()
        .trim()
        .uppercase()
        .max(30)
        .pattern(/^[A-Z0-9-]+$/)
        .messages({ 'string.pattern.base': '{#label} may only have letters, digits and hyphens' })
        .required(),
    },
  },
  onePayment: { params: { paymentId: publicId } },
  startPayment: {
    params: { holdId: publicId },
    body: {
      name: Joi.string()
        .trim()
        .max(100)
        // With a letter in it, and nothing invisible but the joiners that Indian scripts need.
        .pattern(/\p{L}/u)
        .pattern(/^(?:[^\p{C}\p{Zl}\p{Zp}\p{So}<>]|\u200c|\u200d)+$/u)
        .required(),
      // The gateway takes an Indian number only, and a lost ticket is found by it (Q59).
      mobile: Joi.string()
        .pattern(/^[6-9]\d{9}$/)
        .messages({ 'string.pattern.base': '{#label} must be an Indian mobile number of 10 digits' })
        .required(),
      email: Joi.string().trim().lowercase().max(100).email({ tlds: false, allowUnicode: false }),
    },
  },
  oneBooking: { params: { bookingId: publicId } },
  hold: {
    body: {
      ...showId,
      // The company's own limit (MAX_SEATS_PER_BOOKING) is at most 50 and is checked by the engine.
      seatIds: Joi.array()
        .items(Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER))
        .min(1)
        .max(50)
        .unique()
        .required(),
    },
  },
};
