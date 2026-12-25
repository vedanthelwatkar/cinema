'use strict';
// Screen on the generic master pattern (docs/backoffice.md → Screens & seat layout; mockup
// ScreenCategory_Layout 3–4). Permission module Screens; cinema-scoped through the screen's
// CinemaId (out of scope = 404, D38). A screen never moves to another cinema (its layouts and
// shows belong there). Capacity is read-only: publishing a layout sets it to the seat count.
// Sub-resources: supported formats and online seat rules (services/screenSettings.service.js),
// layouts and seat blocks (routes/screens.routes.js).
const Joi = require('joi');
const { fieldError, ConflictError, CODES } = require('@cbp/common/errors');
const {
  getSequelize,
  getModels,
  QueryTypes,
  cinemaScope,
  inCinemaScope,
  withTenant,
  LOCK,
} = require('@cbp/db');
const { MODULES, SCREEN_TYPES, CHANNEL_TYPES } = require('@cbp/common/constants');
const { CATEGORY_IN_USE_SQL } = require('../services/layoutVersions');
const { lockScreen } = require('../services/screenLock');
const { assertNoFutureShows } = require('../services/futureShows');
const { defineMaster } = require('./defineMaster');
const f = require('./fields');

const meters = () => Joi.number().positive().max(999.99).precision(2);

async function screenRules(ctx, input, { op, existing }) {
  // Before the compare-and-set, so before any row lock: no show or block is being saved meanwhile (D91).
  if (op === 'deactivate') await lockScreen(ctx, existing.Id);
  if (op !== 'create' && op !== 'update') return;
  // checkRefs already proved the cinema is an active one of this tenant (LOCK.HOLD).
  if (!inCinemaScope(ctx, input.cinemaId))
    throw fieldError('body.cinemaId', 'does not exist or is inactive', 'ref.invalid');
  if (existing && existing.CinemaId !== input.cinemaId)
    throw fieldError('body.cinemaId', 'a screen cannot move to another cinema', 'any.immutable');
}

const SCREEN = defineMaster({
  key: 'screens',
  model: 'Screen',
  entity: 'Screen',
  plural: 'Screens',
  module: MODULES.Screens,
  // The schedule has a row per screen; the seat rules of a cinema name its screens.
  readableWith: [MODULES.Schedules, MODULES.Cinemas],
  defaultSort: 'code',
  fields: {
    cinemaId: {
      column: 'CinemaId',
      schema: f.id(),
      ref: { model: 'Cinema', scope: 'tenant' },
      required: true,
      filter: true,
    },
    code: { column: 'Code', schema: f.code(20), required: true, search: true, sort: true },
    name: { column: 'Name', schema: f.name(100), required: true, search: true, sort: true },
    screenType: {
      column: 'ScreenType',
      schema: Joi.string().valid(...Object.values(SCREEN_TYPES)),
      required: true,
      filter: true,
    },
    projectionTypeId: {
      column: 'ProjectionTypeId',
      schema: f.id(),
      filter: true,
      ref: { model: 'ProjectionType', scope: 'global' },
    },
    description: { column: 'Description', schema: f.text(500) },
    widthMeters: { column: 'WidthMeters', schema: meters(), type: 'decimal' },
    heightMeters: { column: 'HeightMeters', schema: meters(), type: 'decimal' },
    cleaningMinutes: {
      column: 'CleaningMinutes',
      schema: Joi.number().integer().min(0).max(120),
      default: 15,
    },
    capacity: { column: 'Capacity', readOnly: true, default: 0, openapiType: 'integer', sort: true },
  },
  unique: { UQ_Screen_TenantId_CinemaId_Code: 'code', UQ_Screen_TenantId_CinemaId_Name: 'name' },
  scopeWhere: (ctx) => cinemaScope(ctx, 'CinemaId'),
  beforeWrite: screenRules,
  lockedChecks: async (ctx, input, { op, existing }) => {
    if (op === 'deactivate') await assertNoFutureShows(ctx, { ScreenId: existing.Id }, 'This screen');
  },
});

/** An online seat rule of any screen uses this category / channel (locking read, D40). */
async function usedByOnlineRule(ctx, where) {
  return getModels().OnlineSeatRule.findOne({
    where: withTenant(ctx, where),
    attributes: ['Id'],
    ...LOCK.COMMITTED,
  });
}
const RULE_IN_USE = (what) =>
  new ConflictError(
    CODES.CONFLICT,
    `This ${what} is used by a screen's online seat rules. Remove those rules first.`,
    { reason: 'IN_USE', usedBy: 'online seat rule' },
  );

/**
 * Seat category deactivation (lockedChecks: after the CAS, locking reads, D40): refused while the
 * layout of any screen in use, scheduled or in draft uses it. Draft saves read categories with LOCK.HOLD.
 */
async function seatCategoryLocks(ctx, input, { op, existing }) {
  if (op !== 'deactivate') return;
  if (await usedByOnlineRule(ctx, { SeatCategoryId: existing.Id })) throw RULE_IN_USE('seat category');
  const hit = await getSequelize().query(CATEGORY_IN_USE_SQL, {
    replacements: { tenantId: ctx.tenantId, categoryId: existing.Id },
    type: QueryTypes.SELECT,
  });
  if (hit.length)
    throw new ConflictError(
      CODES.CONFLICT,
      'This seat category is used by a current or draft seat layout. Change the layout first.',
      { reason: 'IN_USE', usedBy: 'seat layout' },
    );
}

/**
 * Sales channel: online seat rules only make sense for an active ONLINE channel, so
 * deactivating it or changing its type away from ONLINE is refused while a rule uses it.
 */
async function salesChannelLocks(ctx, input, { op, existing }) {
  const leavesOnline =
    op === 'deactivate' ||
    (op === 'update' &&
      existing.ChannelType === CHANNEL_TYPES.ONLINE &&
      input.channelType !== CHANNEL_TYPES.ONLINE);
  if (leavesOnline && (await usedByOnlineRule(ctx, { SalesChannelId: existing.Id })))
    throw RULE_IN_USE('sales channel');
}

module.exports = { SCREEN, screenRules, seatCategoryLocks, salesChannelLocks };
