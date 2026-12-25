'use strict';
// Joi schemas for shows (docs/backoffice.md → Scheduling).
const Joi = require('joi');
const { listQuery, cursorQuery } = require('@cbp/common/pagination');
const { SHOW_STATUS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const SHOW_SORT = Object.freeze({ startsAt: 'StartsAtUtc', id: 'Id' });
const showParam = { id: f.id().required() };
const minutes = (max) => Joi.number().integer().min(0).max(max);

const salesChannels = () =>
  Joi.array()
    .items(Joi.object({ salesChannelId: f.id().required(), isOpen: Joi.boolean().required() }))
    .max(100)
    .unique('salesChannelId');
const prices = () =>
  Joi.array()
    .items(
      Joi.object({
        seatCategoryId: f.id().required(),
        pricePaise: f.paise().allow(null).default(null),
        price3dPaise: f
          .paise()
          .allow(null)
          .default(null)
          .description('added to the price when the show is in 3D; not used otherwise'),
      }),
    )
    .max(100)
    .unique('seatCategoryId');

const time = () =>
  Joi.string()
    .trim()
    .pattern(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:mm')
    .description("cinema clock time; before the cinema's day start it is early the next calendar day");

const body = {
  screenId: f.id().required(),
  movieId: f.id().required(),
  languageId: f.id().required().description("one of the film's languages"),
  movieFormatId: f.id().required().description('supported by both the screen and the film'),
  soundFormatId: f.id().allow(null).default(null).description("one of the film's sound formats"),
  censorRatingId: f.id().description("omitted = the film's own"),
  businessDate: f.isoDate().required().description("the cinema's business date"),
  time: time().required(),
  intervalMinutes: minutes(60).description("omitted = the cinema's own for this film, else the film's"),
  endCreditMinutes: minutes(60).allow(null).description("omitted = the film's"),
  trailerMinutes: minutes(60).description(
    "trailers and advertisements; omitted = the cinema's default for a new show, unchanged for an existing one",
  ),
  bookingOpensAtUtc: f.utc().allow(null).default(null).description('null = as soon as the show is open'),
  bookingClosesMinutes: Joi.number()
    .integer()
    .min(-1440)
    .max(1440)
    .description(
      "when online booking closes, in minutes from the start: -120 = two hours before, 120 = two hours after, at the latest when the show ends; omitted = the cinema's default for a new show, unchanged for an existing one",
    ),
  isSpecialShow: Joi.boolean().default(false),
  isPaidPreview: Joi.boolean().default(false).description('may be shown before the release date'),
  remarks: f.text(300).allow(null).empty('').default(null).description('for staff only'),
  salesChannels: salesChannels().description(
    'omitted: a new show opens every channel its film may be sold on, an existing one keeps its own',
  ),
  prices: prices().description(
    'the whole price list; omitted = unchanged. A first price needs Pricing:create or Pricing:edit as well, a change Pricing:edit',
  ),
};
// D105: each show is its own transaction, and a request must end within 30 seconds.
const MAX_OPEN = 50;
// The same limit for copies (D105). A target date is one transaction, so there are at most a month of them.
const MAX_COPIES = 200;
const MAX_COPY_DATES = 31;
const listOf = (item, max) => Joi.array().items(item).min(1).max(max).unique();
const dates = () =>
  listOf(f.isoDate(), MAX_COPY_DATES)
    .required()
    .description(`the business dates to copy to; at most ${MAX_COPIES} copies in one request`);
const state = { params: showParam, body: { rowVersion: f.rowVersion() } };

const shows = {
  list: {
    query: {
      ...listQuery(SHOW_SORT, 'startsAt'),
      cinemaId: f.id().required(),
      fromDate: f.isoDate().required(),
      toDate: f.isoDate().required().description('inclusive; at most 31 days after fromDate'),
      screenId: f.id(),
      movieId: f.id(),
      status: Joi.string().valid(...Object.values(SHOW_STATUS)),
    },
  },
  get: { params: showParam },
  create: { body },
  update: { params: showParam, body: { ...body, rowVersion: f.rowVersion() } },
  open: state,
  takeOffSale: state,
  close: state,
  cancel: { ...state, body: { ...state.body, cancelBookings: Joi.boolean().default(false) } },
  openMany: {
    body: {
      shows: Joi.array()
        .items(Joi.object({ id: f.id().required(), rowVersion: f.rowVersion() }))
        .min(1)
        .max(MAX_OPEN)
        .unique('id')
        .required(),
    },
  },
  copy: {
    body: {
      showIds: listOf(f.id(), MAX_COPIES).required().description('shows of one cinema'),
      dates: dates(),
      screenIds: listOf(f.id(), MAX_COPIES).description(
        "screens of the same cinema, each gets every show; omitted = the show's own screen",
      ),
      time: time().description(
        "for one show only: the new time, HH:mm on the cinema clock; omitted = the show's own",
      ),
    },
  },
  copyDays: {
    body: {
      cinemaId: f.id().required(),
      fromDate: f.isoDate().required().description('the business date whose shows are copied'),
      dates: dates(),
      screenIds: listOf(f.id(), MAX_COPIES).description('only the shows of these screens; omitted = all'),
    },
  },
  sales: {
    params: showParam,
    body: {
      rowVersion: f.rowVersion(),
      prices: prices().description(
        'the whole price list; omitted = unchanged. A first price needs Pricing:create or Pricing:edit as well, a change Pricing:edit',
      ),
      salesChannels: salesChannels().description('omitted = unchanged'),
    },
  },
  priceHistory: { params: showParam, query: cursorQuery() },
};

module.exports = { shows, SHOW_SORT, MAX_COPIES };
