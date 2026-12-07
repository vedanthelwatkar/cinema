'use strict';
// Joi schemas for the screen sub-resources: formats, layouts, seat blocks, online seat rules.
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const { SEAT_TYPES, SEAT_BLOCK_REASONS, MAX_LAYOUT_SEATS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const screenParam = { id: f.id().required() };
const bigId = () => Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER);
// An instant, never a wall time: the offset is required (Z or ±hh:mm), otherwise the server's own
// zone would decide what "10:00" means. Ordering and "not in the past" are checked by the service.
// (isoDate() is not used: it converts before other rules run, so a missing offset would pass.)
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const utc = () =>
  Joi.string()
    .trim()
    .max(40)
    .pattern(INSTANT, 'ISO 8601 instant with Z or ±hh:mm')
    .custom((v, h) => {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) || d.getUTCFullYear() >= 2100 ? h.error('date.base') : d.toISOString();
    })
    .messages({ 'date.base': '{{#label}} must be a valid date before 2100' });

const formats = {
  get: { params: screenParam },
  put: {
    params: screenParam,
    body: {
      rowVersion: f.rowVersion(),
      movieFormatIds: Joi.array().items(f.id()).max(20).unique().required(),
    },
  },
};

const seat = Joi.object({
  row: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^[A-Z]{1,3}$/, 'row label (A-ZZZ)')
    .required(),
  number: Joi.number().integer().min(1).max(999).required(),
  label: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^[A-Z0-9-]{1,10}$/, 'seat label (A-Z, 0-9, -)')
    .required(),
  x: Joi.number().integer().min(0).max(99).required(),
  y: Joi.number().integer().min(0).max(99).required(),
  seatCategoryId: f.id().required(),
  type: Joi.string()
    .valid(...Object.values(SEAT_TYPES))
    .default(SEAT_TYPES.NORMAL),
  coupleGroup: Joi.number().integer().min(1).max(500).allow(null).default(null),
});

const layoutParam = { id: f.id().required(), layoutId: f.id().required() };

const layouts = {
  list: {
    params: screenParam,
    query: listQuery({ version: 'Version', id: 'Id' }, '-version'),
  },
  get: { params: layoutParam },
  saveDraft: {
    params: screenParam,
    body: {
      rowVersion: f.rowVersion().allow(null).description("the draft's rowVersion; null to start a new draft"),
      grid: Joi.object({
        rows: Joi.number().integer().min(1).max(100).required(),
        cols: Joi.number().integer().min(1).max(100).required(),
      }).required(),
      seats: Joi.array().items(seat).min(1).max(MAX_LAYOUT_SEATS).required(),
    },
  },
  publish: { params: screenParam, body: { rowVersion: f.rowVersion() } },
  discard: { params: screenParam, query: { rowVersion: f.rowVersion() } },
};

const blocks = {
  list: {
    params: screenParam,
    query: {
      ...listQuery({ fromUtc: 'FromUtc', createdAt: 'CreatedAtUtc', id: 'Id' }, '-fromUtc'),
      active: Joi.boolean().description('true: not released and not ended'),
      seatId: bigId(),
    },
  },
  create: {
    params: screenParam,
    body: {
      seatIds: Joi.array().items(bigId()).min(1).max(MAX_LAYOUT_SEATS).unique().required(),
      reason: Joi.string()
        .valid(...Object.values(SEAT_BLOCK_REASONS))
        .required(),
      fromUtc: utc().required(),
      toUtc: utc()
        .allow(null)
        .default(null)
        .description('null = open-ended; after fromUtc and in the future'),
      note: f.text(300).allow(null).empty('').default(null),
    },
  },
  release: { params: { id: f.id().required(), blockId: bigId().required() } },
  history: {
    params: { id: f.id().required(), seatId: bigId().required() },
    query: listQuery({ atUtc: 'AtUtc', id: 'Id' }, '-atUtc'),
  },
};

const rules = {
  get: { params: screenParam },
  put: {
    params: screenParam,
    body: {
      rowVersion: f.rowVersion(),
      items: Joi.array()
        .items(
          Joi.object({
            seatCategoryId: f.id().required(),
            salesChannelId: f.id().required(),
            releaseMinutesBeforeShow: Joi.number().integer().min(1).max(1440).allow(null).default(null),
            maxOnlinePercent: Joi.number().integer().min(0).max(100).allow(null).default(null),
          })
            .custom((v, h) => {
              const n = [v.releaseMinutesBeforeShow, v.maxOnlinePercent].filter((x) => x !== null).length;
              return n === 1 ? v : h.error('rule.exactlyOne');
            })
            .messages({
              'rule.exactlyOne': 'set exactly one of releaseMinutesBeforeShow or maxOnlinePercent',
            }),
        )
        .max(200)
        .unique((a, b) => a.seatCategoryId === b.seatCategoryId && a.salesChannelId === b.salesChannelId)
        .required(),
    },
  },
};

module.exports = { formats, layouts, blocks, rules, seat };
