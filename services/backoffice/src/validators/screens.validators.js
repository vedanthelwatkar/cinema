'use strict';
// Joi schemas for the screen sub-resources: formats, layouts, seat blocks, online seat rules.
const Joi = require('joi');
const { listQuery, cursorQuery } = require('@cbp/common/pagination');
const { SEAT_TYPES, SEAT_BLOCK_REASONS, MAX_LAYOUT_SEATS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const screenParam = { id: f.id().required() };
const bigId = () => Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER);
const { utc } = f;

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

const seatLabel = () =>
  Joi.string()
    .trim()
    .uppercase()
    .pattern(/^[A-Z0-9-]{1,10}$/, 'seat label (A-Z, 0-9, -)');

const seat = Joi.object({
  row: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^[A-Z]{1,3}$/, 'row label (A-ZZZ)')
    .required(),
  number: Joi.number().integer().min(1).max(999).required(),
  label: seatLabel().required(),
  x: Joi.number().integer().min(0).max(99).required(),
  y: Joi.number().integer().min(0).max(99).required(),
  seatCategoryId: f.id().required(),
  type: Joi.string()
    .valid(...Object.values(SEAT_TYPES))
    .default(SEAT_TYPES.NORMAL),
  coupleGroup: Joi.number().integer().min(1).max(500).allow(null).default(null),
});

// A6.8: the one sort allow-list per resource; the services import these.
const LAYOUT_SORT = Object.freeze({ version: 'Version', id: 'Id' });
const BLOCK_SORT = Object.freeze({ fromUtc: 'FromUtc', createdAt: 'CreatedAtUtc', id: 'Id' });

const layoutParam = { id: f.id().required(), layoutId: f.id().required() };

const layouts = {
  list: {
    params: screenParam,
    query: listQuery(LAYOUT_SORT, '-version'),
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
  publish: {
    params: screenParam,
    body: {
      rowVersion: f.rowVersion(),
      effectiveFrom: f.isoDate(),
      confirmMovedBlocks: Joi.array()
        .items(seatLabel())
        .max(MAX_LAYOUT_SEATS)
        .unique()
        .description('after 409 BLOCKED_SEATS_MOVED: exactly the labels it listed'),
    },
  },
  unschedule: { params: layoutParam, body: { rowVersion: f.rowVersion() } },
  discard: { params: screenParam, query: { rowVersion: f.rowVersion() } },
};

const blocks = {
  list: {
    params: screenParam,
    query: {
      ...listQuery(BLOCK_SORT, '-fromUtc'),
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
  releaseMany: {
    params: screenParam,
    body: { blockIds: Joi.array().items(bigId()).min(1).max(MAX_LAYOUT_SEATS).unique().required() },
  },
  history: {
    params: { id: f.id().required(), seatId: bigId().required() },
    query: cursorQuery(), // A49: newest first, keyset (no OFFSET)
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

module.exports = { formats, layouts, blocks, rules, seat, LAYOUT_SORT, BLOCK_SORT };
