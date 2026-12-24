'use strict';
// Joi schemas for shows (docs/backoffice.md → Scheduling).
const Joi = require('joi');
const { listQuery, cursorQuery } = require('@cbp/common/pagination');
const { SHOW_STATUS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const SHOW_SORT = Object.freeze({ startsAt: 'StartsAtUtc', id: 'Id' });
const showParam = { id: f.id().required() };
const minutes = (max) => Joi.number().integer().min(0).max(max);

const body = {
  screenId: f.id().required(),
  movieId: f.id().required(),
  languageId: f.id().required().description("one of the film's languages"),
  movieFormatId: f.id().required().description('supported by both the screen and the film'),
  soundFormatId: f.id().allow(null).default(null).description("one of the film's sound formats"),
  censorRatingId: f.id().description("omitted = the film's own"),
  businessDate: f.isoDate().required().description("the cinema's business date"),
  time: Joi.string()
    .trim()
    .pattern(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:mm')
    .required()
    .description("cinema clock time; before the cinema's day start it is early the next calendar day"),
  intervalMinutes: minutes(60).description("omitted = the cinema's own for this film, else the film's"),
  endCreditMinutes: minutes(60).allow(null).description("omitted = the film's"),
  trailerMinutes: minutes(60).default(0),
  bookingOpensAtUtc: f.utc().allow(null).default(null).description('null = as soon as the show is open'),
  bookingClosesMinutesBefore: minutes(1440).default(10),
  isSpecialShow: Joi.boolean().default(false),
  isPaidPreview: Joi.boolean().default(false).description('may be shown before the release date'),
  remarks: f.text(300).allow(null).empty('').default(null).description('for staff only'),
  salesChannels: Joi.array()
    .items(Joi.object({ salesChannelId: f.id().required(), isOpen: Joi.boolean().required() }))
    .max(100)
    .unique('salesChannelId')
    .description(
      'omitted: a new show opens every channel its film may be sold on, an existing one keeps its own',
    ),
  prices: Joi.array()
    .items(
      Joi.object({
        seatCategoryId: f.id().required(),
        pricePaise: f.paise().allow(null).default(null),
        price3dPaise: f.paise().allow(null).default(null),
      }),
    )
    .max(100)
    .unique('seatCategoryId')
    .description('the whole price list; omitted = unchanged. A change needs Pricing:edit as well'),
};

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
  priceHistory: { params: showParam, query: cursorQuery() },
};

module.exports = { shows, SHOW_SORT };
