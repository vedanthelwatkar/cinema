'use strict';
// Cinema sub-resources (A68: schemas live in validators/, not in route files).
const Joi = require('joi');
const { SEAT_CHANNEL_BLOCKS } = require('@cbp/common/constants');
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

const cinemaParam = { id: f.id().required() };
const note = () => f.text(300).empty('').allow(null).default(null);
const optId = () => f.id().allow(null).default(null);
const sameScope = (a, b) =>
  a.screenId === b.screenId &&
  a.seatCategoryId === b.seatCategoryId &&
  a.seatLabel === b.seatLabel &&
  a.blockFor === b.blockFor;

// D83: a rule's scope is the cinema, narrowed by screen, seat category or one seat (screen + label).
const seatChannelRules = {
  get: { params: cinemaParam },
  put: {
    params: cinemaParam,
    body: {
      rowVersion: f.rowVersion(),
      items: Joi.array()
        .items(
          Joi.object({
            screenId: optId(),
            seatCategoryId: optId(),
            seatLabel: Joi.string()
              .trim()
              .uppercase()
              .pattern(/^[A-Z0-9-]{1,10}$/, 'seat label (A-Z, 0-9, -)')
              .allow(null)
              .default(null)
              .when('screenId', {
                is: null,
                then: Joi.valid(null).messages({ 'any.only': '"seatLabel" needs a "screenId"' }),
              })
              .when('seatCategoryId', {
                not: null,
                then: Joi.valid(null).messages({
                  'any.only': '"seatLabel" and "seatCategoryId" can\'t both be set (a seat has one category)',
                }),
              }),
            blockFor: Joi.string()
              .valid(...Object.values(SEAT_CHANNEL_BLOCKS))
              .required()
              .description('ONLINE = not sold on web/partner channels; POS = not sold at the box office'),
            note: note(),
          }),
        )
        .max(200)
        .unique(sameScope)
        .messages({ 'array.unique': 'the same scope and side is listed twice' })
        .required(),
    },
  },
};

// D83: house seats (seat blocks with reason HOUSE) go back on sale N minutes before the show.
const houseReleaseRules = {
  get: { params: cinemaParam },
  put: {
    params: cinemaParam,
    body: {
      rowVersion: f.rowVersion(),
      items: Joi.array()
        .items(
          Joi.object({
            screenId: optId(),
            releaseMinutesBeforeShow: Joi.number().integer().min(1).max(1440).required(),
            daysOfWeek: Joi.array()
              .items(Joi.number().integer().min(1).max(7))
              .min(1)
              .max(7)
              .unique()
              .required()
              .description('ISO weekdays, 1 = Monday'),
            fromDate: f.isoDate().allow(null).default(null).description('cinema-local date, inclusive'),
            toDate: f.isoDate().allow(null).default(null).description('cinema-local date, inclusive'),
            note: note(),
          }),
        )
        .max(50)
        .unique(
          (a, b) =>
            a.screenId === b.screenId &&
            a.releaseMinutesBeforeShow === b.releaseMinutesBeforeShow &&
            a.fromDate === b.fromDate &&
            a.toDate === b.toDate &&
            [...a.daysOfWeek].sort().join() === [...b.daysOfWeek].sort().join(),
        )
        .messages({ 'array.unique': 'the same rule is listed twice' })
        .required(),
    },
  },
};

module.exports = { operatingHours, seatChannelRules, houseReleaseRules };
