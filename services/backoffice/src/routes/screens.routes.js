'use strict';
// /api/admin/screens — Screen on the generic master router (module Screens, cinema-scoped),
// plus its sub-resources from one route table: supported formats, versioned seat layouts,
// seat blocks + seat status history, online seat rules (docs/backoffice.md → Screens & seat
// layout, D42).
const { authorize } = require('@cbp/common/auth/middleware');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { SCREEN } = require('../masters/screenMasters');
const { routeTable, pageOf, cursorPageOf } = require('@cbp/common/http/routeTable');
const { createScreenLayouts } = require('../services/screenLayouts.service');
const { LAYOUT_USAGE } = require('../services/layoutVersions');
const { createSeatBlocks } = require('../services/seatBlocks.service');
const { createScreenSettings } = require('../services/screenSettings.service');
const { sharedReads } = require('../http/sharedReads');
const v = require('../validators/screens.validators');

const S = MODULES.Screens;
const { read, create, edit } = ACTIONS;
const BASE = '/api/admin/screens';

// A show can only be in a format of its screen.
const SHARED = { getScreenFormats: [MODULES.Schedules] };

function subTable({ layouts, blocks, settings }) {
  const table = routeTable({
    base: BASE,
    tag: 'Screens',
    routes: [
      {
        method: 'get',
        path: '/:id/formats',
        perm: [S, read],
        schema: v.formats.get,
        operationId: 'getScreenFormats',
        summary: 'Supported movie formats, with the screen rowVersion',
        response: 'ScreenFormats',
        handler: (req) => settings.getFormats(req.ctx, req.params.id),
      },
      {
        method: 'put',
        path: '/:id/formats',
        perm: [S, edit],
        schema: v.formats.put,
        operationId: 'replaceScreenFormats',
        summary: 'Replace the supported movie formats; send the screen rowVersion',
        response: 'ScreenFormats',
        conflict: 'STALE_WRITE or CONFLICT (IN_USE: a show on sale uses the format)',
        handler: (req) => settings.replaceFormats(req.ctx, req.params.id, req.body),
      },
      {
        method: 'get',
        path: '/:id/layouts',
        perm: [S, read],
        schema: v.layouts.list,
        operationId: 'listScreenLayouts',
        summary: 'Layout versions of a screen (no seats), newest first',
        response: 'ScreenLayoutPage',
        handler: (req) => layouts.list(req.ctx, req.params.id, req.query),
      },
      {
        method: 'get',
        path: '/:id/layouts/:layoutId',
        perm: [S, read],
        schema: v.layouts.get,
        operationId: 'getScreenLayout',
        summary: 'One layout version with its seat map (one query)',
        response: 'ScreenLayoutDetail',
        handler: (req) => layouts.get(req.ctx, req.params.id, req.params.layoutId),
      },
      {
        method: 'put',
        path: '/:id/layouts/draft',
        perm: [S, edit],
        schema: v.layouts.saveDraft,
        operationId: 'saveScreenLayoutDraft',
        summary:
          "Create (rowVersion null) or replace the screen's draft layout: 1–1,000 seats, unique labels and cells inside the grid, one row label per grid row, active categories, couples as adjacent pairs. 400 details point at body.seats.<i>.<field>",
        response: 'ScreenLayoutDetail',
        conflict: 'STALE_WRITE',
        handler: (req) => layouts.saveDraft(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/:id/layouts/draft/publish',
        perm: [S, edit],
        schema: v.layouts.publish,
        operationId: 'publishScreenLayoutDraft',
        summary:
          'Publish the draft: it becomes the latest version (isCurrent), used from effectiveFrom (cinema business date, default today, on or after the previous version’s start; the previous version is used until the day before), and sets the screen capacity; send the draft rowVersion. Seat blocks that reach into its time are carried over by seat label',
        response: 'ScreenLayoutDetail',
        conflict:
          'STALE_WRITE or CONFLICT (ACTIVE_BLOCKS: details.seats are blocked and not in the new version; COUPLE_HALF_BLOCKED: details.seats are couple seats whose other half is blocked; BLOCKED_SEATS_MOVED: details.moved lists { label, from: { x, y }, to: { x, y } } of the blocked seats and seats with a channel rule that are at another place: send exactly those labels as confirmMovedBlocks)',
        handler: (req) => layouts.publish(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/:id/layouts/:layoutId/unschedule',
        perm: [S, edit],
        schema: v.layouts.unschedule,
        operationId: 'unscheduleScreenLayout',
        summary:
          'Take back the latest published version before its first day: it becomes the draft again and the version before it runs on; send its rowVersion',
        response: 'ScreenLayoutDetail',
        conflict:
          'STALE_WRITE or CONFLICT (NOT_LATEST, IN_EFFECT, DRAFT_EXISTS, SHOWS_EXIST: a show uses it, SEATS_USED: a seat of it was blocked)',
        handler: (req) => layouts.unschedule(req.ctx, req.params.id, req.params.layoutId, req.body),
      },
      {
        method: 'delete',
        path: '/:id/layouts/draft',
        status: 204,
        perm: [S, edit],
        schema: v.layouts.discard,
        operationId: 'discardScreenLayoutDraft',
        summary: 'Discard the draft; rowVersion in the query',
        response: null,
        conflict: 'STALE_WRITE',
        handler: (req) => layouts.discard(req.ctx, req.params.id, req.query),
      },
      {
        method: 'get',
        path: '/:id/seat-blocks',
        perm: [S, read],
        schema: v.blocks.list,
        operationId: 'listSeatBlocks',
        summary: 'Seat blocks of a screen, paginated; active = not released and not ended',
        response: 'SeatBlockPage',
        handler: (req) => blocks.list(req.ctx, req.params.id, req.query),
      },
      {
        method: 'post',
        path: '/:id/seat-blocks',
        created: true,
        perm: [S, create],
        schema: v.blocks.create,
        operationId: 'createSeatBlocks',
        summary:
          'Block seats of a layout in use or scheduled (BROKEN/HOUSE/VIP) for [fromUtc, toUtc); toUtc null = until released, not allowed on a layout with a last day (its own or its last show’s, whichever is later). Applies to the open shows in that time; heldSeats are blocked too, but a customer is buying them now. Writes seat status history. 409 OVERLAP lists the seats already blocked',
        response: 'SeatBlockList',
        conflict: 'CONFLICT (NO_LAYOUT, OVERLAP, or SEATS_BOOKED with details.seats and details.shows)',
        handler: (req) => blocks.create(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/:id/seat-blocks/release',
        perm: [S, edit],
        schema: v.blocks.releaseMany,
        operationId: 'releaseSeatBlocks',
        summary:
          'Release 1–1,000 seat blocks of the screen now, all or none, with their copies on other layout versions; writes seat status history',
        response: 'SeatBlocksReleased',
        conflict: 'CONFLICT (RELEASED or ENDED: details.blockIds were already released, or have ended)',
        handler: (req) => blocks.releaseMany(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/:id/seat-blocks/:blockId/release',
        perm: [S, edit],
        schema: v.blocks.release,
        operationId: 'releaseSeatBlock',
        summary:
          'Release (unblock) a seat block now, with its copies on other layout versions; writes seat status history',
        response: 'SeatBlock',
        conflict: 'CONFLICT (RELEASED or ENDED, with details.blockIds as for many)',
        handler: (req) => blocks.release(req.ctx, req.params.id, req.params.blockId),
      },
      {
        method: 'get',
        path: '/:id/seats/:seatId/history',
        perm: [S, read],
        schema: v.blocks.history,
        operationId: 'listSeatStatusHistory',
        summary: 'Status history of one seat, newest first (keyset: pass nextCursor back as cursor)',
        response: 'SeatStatusHistoryPage',
        handler: (req) => blocks.history(req.ctx, req.params.id, req.params.seatId, req.query),
      },
      {
        method: 'get',
        path: '/:id/online-seat-rules',
        perm: [S, read],
        schema: v.rules.get,
        operationId: 'getOnlineSeatRules',
        summary: 'Online seat rules (per seat category + online sales channel), with the screen rowVersion',
        response: 'OnlineSeatRules',
        handler: (req) => settings.getRules(req.ctx, req.params.id),
      },
      {
        method: 'put',
        path: '/:id/online-seat-rules',
        perm: [S, edit],
        schema: v.rules.put,
        operationId: 'replaceOnlineSeatRules',
        summary:
          'Replace the online seat rules; each sets exactly one of releaseMinutesBeforeShow or maxOnlinePercent; channels must be ONLINE',
        response: 'OnlineSeatRules',
        conflict: 'STALE_WRITE',
        handler: (req) => settings.replaceRules(req.ctx, req.params.id, req.body),
      },
    ],
  });
  return sharedReads(BASE, table, SHARED);
}

const int = { type: 'integer' };
const str = { type: 'string' };
const nint = { type: 'integer', nullable: true };
const dt = { type: 'string', format: 'date-time' };
const ndt = { ...dt, nullable: true };
const obj = (properties) => ({ type: 'object', required: Object.keys(properties), properties });
const seatProps = {
  id: int,
  row: str,
  number: int,
  label: str,
  x: int,
  y: int,
  seatCategoryId: int,
  type: { type: 'string', enum: ['NORMAL', 'WHEELCHAIR', 'COMPANION', 'COUPLE'] },
  coupleGroup: nint,
};
const layoutProps = {
  id: int,
  screenId: int,
  version: int,
  status: { type: 'string', enum: ['DRAFT', 'PUBLISHED'] },
  isCurrent: { type: 'boolean', description: 'the latest published version; it may start in the future' },
  grid: obj({ rows: int, cols: int }),
  seatCount: int,
  publishedAtUtc: ndt,
  effectiveFrom: {
    type: 'string',
    format: 'date',
    nullable: true,
    description: 'first business date the version applies to (published only)',
  },
  effectiveTo: {
    type: 'string',
    format: 'date',
    nullable: true,
    description: 'last business date; null = open-ended',
  },
  rowVersion: str,
  createdAtUtc: dt,
  updatedAtUtc: dt,
};
const blockProps = {
  id: int,
  screenId: int,
  seatId: int,
  seatLabel: { type: 'string', nullable: true },
  reason: { type: 'string', enum: ['BROKEN', 'HOUSE', 'VIP'] },
  fromUtc: dt,
  toUtc: ndt,
  note: { type: 'string', nullable: true },
  releasedAtUtc: ndt,
  createdAtUtc: dt,
  carriedFromId: {
    ...nint,
    description: 'the original block, when this one was carried to a new layout version; released together',
  },
};
const ruleProps = {
  seatCategoryId: int,
  salesChannelId: int,
  releaseMinutesBeforeShow: nint,
  maxOnlinePercent: nint,
};
const SCHEMAS = {
  ScreenFormats: obj({ movieFormatIds: { type: 'array', items: int }, rowVersion: str }),
  ScreenLayout: obj({
    ...layoutProps,
    usage: {
      type: 'string',
      enum: Object.values(LAYOUT_USAGE),
      nullable: true,
      description:
        "on the cinema's business date today: IN_USE (also when over, while a future show uses it), or SCHEDULED for a later date; null = a draft, over, or replaced from its own first day. Only seats of a version with a usage can be blocked",
    },
  }),
  ScreenLayoutPage: pageOf('ScreenLayout'),
  Seat: obj(seatProps),
  ScreenLayoutDetail: obj({
    ...layoutProps,
    seats: { type: 'array', items: { $ref: '#/components/schemas/Seat' } },
  }),
  SeatBlock: obj(blockProps),
  SeatBlockList: obj({
    items: { type: 'array', items: { $ref: '#/components/schemas/SeatBlock' } },
    heldSeats: {
      type: 'array',
      items: obj({ showId: int, seatLabel: str }),
      description: 'seats a customer was holding when they were blocked: that hold may still finish',
    },
    otherLayouts: {
      type: 'array',
      items: obj({ screenLayoutId: int, version: int, seatLabels: { type: 'array', items: str } }),
      description:
        'the same seat labels still on sale in this period, in shows opened on another layout version: block them there too if they are the same chairs',
    },
  }),
  SeatBlockPage: pageOf('SeatBlock'),
  SeatBlocksReleased: obj({ released: int }),
  SeatStatusHistory: obj({
    id: int,
    seatId: int,
    seatLabel: str,
    seatBlockId: nint,
    blockFromUtc: { ...ndt, description: 'the period of that block' },
    blockToUtc: { ...ndt, description: 'null = open-ended, or no block' },
    oldStatus: {
      ...str,
      description: 'AVAILABLE or BLOCKED: what the seat was at atUtc, just before this change',
    },
    newStatus: {
      ...str,
      description:
        'what the seat was right after it. The same as oldStatus when the block starts later (see blockFromUtc) or another block still covers the seat',
    },
    reason: { type: 'string', nullable: true },
    note: { type: 'string', nullable: true },
    byUserId: nint,
    atUtc: dt,
  }),
  SeatStatusHistoryPage: cursorPageOf('SeatStatusHistory'),
  OnlineSeatRule: obj(ruleProps),
  OnlineSeatRules: obj({
    items: { type: 'array', items: { $ref: '#/components/schemas/OnlineSeatRule' } },
    rowVersion: str,
  }),
};

function mountScreens(app, { authenticate, tenantContext }) {
  const service = createMasterService(SCREEN);
  const readers = [SCREEN.module, ...SCREEN.readableWith];
  const readGuard = [authenticate, tenantContext, authorize.any(readers, read)];
  const createGuard = [authenticate, tenantContext, authorize(SCREEN.module, create)];
  const editGuard = [authenticate, tenantContext, authorize(SCREEN.module, edit)];
  const layouts = createScreenLayouts(service);
  subTable({
    layouts,
    blocks: createSeatBlocks(service),
    settings: createScreenSettings(service),
  }).mount(app, { authenticate, tenantContext });
  app.use(BASE, createMasterRouter({ service, readGuard, createGuard, editGuard }));
  return service;
}

/** OpenAPI for the sub-resources (src/openapi.js adds the master paths). */
function screensOpenApi() {
  return { paths: subTable({}).openapi(), schemas: SCHEMAS };
}

module.exports = { mountScreens, screensOpenApi, BASE };
