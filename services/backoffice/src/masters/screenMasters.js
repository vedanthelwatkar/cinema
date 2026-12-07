'use strict';
// Screen on the generic master pattern (docs/backoffice.md → Screens & seat layout; mockup
// ScreenCategory_Layout 3–4). Permission module Screens; cinema-scoped through the screen's
// CinemaId (out of scope = 404, D38). A screen never moves to another cinema (its layouts and
// shows belong there). Capacity is read-only: publishing a layout sets it to the seat count.
// Sub-resources: supported formats (services/screenFormats.service.js), layouts, seat blocks,
// online seat rules (routes/screens.routes.js).
const Joi = require('joi');
const { getSequelize, QueryTypes, cinemaScope, inCinemaScope } = require('@cbp/db');
const { MODULES, SCREEN_TYPES } = require('@cbp/common/constants');
const { ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { defineMaster } = require('./defineMaster');
const f = require('./fields');

const fail = (path, message, type) =>
  new ValidationError('Request validation failed.', [{ path, message, type }]);
const meters = () => Joi.number().positive().max(999.99).precision(2);

async function screenRules(ctx, input, { op, existing }) {
  if (op !== 'create' && op !== 'update') return;
  // checkRefs already proved the cinema is an active one of this tenant (LOCK.HOLD).
  if (!inCinemaScope(ctx, input.cinemaId))
    throw fail('body.cinemaId', 'does not exist or is inactive', 'ref.invalid');
  if (existing && existing.CinemaId !== input.cinemaId)
    throw fail('body.cinemaId', 'a screen cannot move to another cinema', 'any.immutable');
}

const SCREEN = defineMaster({
  key: 'screens',
  model: 'Screen',
  entity: 'Screen',
  plural: 'Screens',
  module: MODULES.Screens,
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
});

/**
 * Seat category deactivation (lockedChecks: after the CAS, locking reads, D40): refused while the
 * current or draft layout of any screen uses it. Draft saves read categories with LOCK.HOLD.
 */
const CATEGORY_IN_USE_SQL = `SELECT TOP 1 l.Id AS layoutId
  FROM dbo.Seat s WITH (READCOMMITTEDLOCK)
  JOIN dbo.ScreenLayout l WITH (READCOMMITTEDLOCK) ON l.TenantId = s.TenantId AND l.Id = s.ScreenLayoutId
 WHERE s.TenantId = :tenantId AND s.SeatCategoryId = :categoryId AND (l.IsCurrent = 1 OR l.Status = 'DRAFT')`;

async function seatCategoryLocks(ctx, input, { op, existing }) {
  if (op !== 'deactivate') return;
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

module.exports = { SCREEN, screenRules, seatCategoryLocks, CATEGORY_IN_USE_SQL };
