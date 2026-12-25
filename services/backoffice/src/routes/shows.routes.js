'use strict';
// /api/admin/shows — the schedule (docs/backoffice.md → Scheduling). Module Schedules; prices need Pricing too.
const { MODULES, ACTIONS, SHOW_STATUS, PRICE_SOURCE } = require('@cbp/common/constants');
const { routeTable, pageOf, cursorPageOf } = require('@cbp/common/http/routeTable');
const service = require('../services/shows.service');
const { copy, copyDays } = require('../services/copyShows.service');
const { createShowSales } = require('../services/showSales.service');
const { shows: v } = require('../validators/shows.validators');

const { read, create, edit } = ACTIONS;
const S = MODULES.Schedules;
const BASE = '/api/admin/shows';
const OVERLAP = 'SHOW_OVERLAP (details.shows: the shows in the way)';

const routes = (s) => [
  {
    method: 'get',
    path: '/',
    perm: [S, read],
    schema: v.list,
    operationId: 'listShows',
    summary: 'The schedule of one cinema for a range of business dates (day and week view), by start time',
    response: 'ShowPage',
    handler: (req) => service.list(req.ctx, req.query),
  },
  {
    method: 'get',
    path: '/:id',
    perm: [S, read],
    schema: v.get,
    operationId: 'getShow',
    summary: 'One show with its prices and sales channels',
    response: 'ShowDetail',
    handler: (req) => service.get(req.ctx, req.params.id),
  },
  {
    method: 'post',
    path: '/',
    created: true,
    perm: [S, create],
    schema: v.create,
    operationId: 'createShow',
    summary:
      'Add a show as a draft. The server works out the start and end from the business date, the time and the film. Prices need Pricing:create or Pricing:edit as well',
    response: 'ShowDetail',
    conflict: OVERLAP,
    handler: (req) => service.create(req.ctx, req.body),
  },
  {
    method: 'put',
    path: '/:id',
    perm: [S, edit],
    schema: v.update,
    operationId: 'updateShow',
    summary:
      'Change a draft show, its prices and channels included; send its rowVersion. Changed or emptied prices need Pricing:edit as well; for a first price the right to create prices is enough',
    response: 'ShowDetail',
    conflict: `STALE_WRITE, CONFLICT (NOT_DRAFT) or ${OVERLAP}`,
    handler: (req) => service.update(req.ctx, req.params.id, req.body),
  },
  {
    method: 'get',
    path: '/:id/price-history',
    perm: [MODULES.Pricing, read],
    schema: v.priceHistory,
    operationId: 'listShowPriceHistory',
    summary: 'Price changes of a show, newest first (keyset: pass nextCursor back as cursor)',
    response: 'PriceChangePage',
    handler: (req) => service.priceHistory(req.ctx, req.params.id, req.query),
  },
  {
    method: 'post',
    path: '/copy',
    created: true,
    perm: [S, create],
    schema: v.copy,
    operationId: 'copyShows',
    summary:
      'Copy shows of one cinema to other dates, screens or (one show) another time, as drafts with their prices and channels. The answer lists every copy as made or skipped with the reason',
    response: 'CopyShowsResult',
    handler: (req) => copy(req.ctx, req.body),
  },
  {
    method: 'post',
    path: '/copy-days',
    created: true,
    perm: [S, create],
    schema: v.copyDays,
    operationId: 'copyShowDays',
    summary:
      'Copy all shows of a cinema (or some of its screens) of one business date to other dates, as drafts; cancelled shows are left out. The answer is that of copying shows',
    response: 'CopyShowsResult',
    handler: (req) => copyDays(req.ctx, req.body),
  },
  {
    method: 'post',
    path: '/open',
    perm: [S, edit],
    schema: v.openMany,
    operationId: 'openShows',
    summary:
      'Open up to 50 draft shows for sale, each on its own; the answer says which opened and why others did not',
    response: 'OpenShowsResult',
    handler: (req) => s.openMany(req.ctx, req.body),
  },
  {
    method: 'post',
    path: '/:id/open',
    perm: [S, edit],
    schema: v.open,
    operationId: 'openShow',
    summary:
      'Open a draft show for sale: creates its seats from the layout of its date. 422 PRICES_MISSING or TAX_REFUSED (details.categories) when a price is missing or cannot be taxed',
    response: 'ShowDetail',
    conflict:
      'STALE_WRITE or CONFLICT (NOT_DRAFT, SHOW_STARTED, NO_LAYOUT, REF_INACTIVE, or NOT_ALLOWED_NOW with details.problems)',
    unprocessable: 'PRICES_MISSING or TAX_REFUSED (details.categories), or the tax problem as details.reason',
    handler: (req) => s.open(req.ctx, req.params.id, req.body),
  },
  {
    method: 'post',
    path: '/:id/take-off-sale',
    perm: [S, edit],
    schema: v.takeOffSale,
    operationId: 'takeShowOffSale',
    summary:
      'Take an open show off sale to change it; only if it never had a booking and no seat is being bought',
    response: 'ShowDetail',
    conflict: 'STALE_WRITE, SHOW_NOT_OPEN or CONFLICT (HAS_BOOKINGS, SEATS_SOLD, SHOW_ENDED)',
    handler: (req) => s.takeOffSale(req.ctx, req.params.id, req.body),
  },
  {
    method: 'post',
    path: '/:id/close',
    perm: [S, edit],
    schema: v.close,
    operationId: 'closeShow',
    summary: 'Stop selling an open show',
    response: 'ShowDetail',
    conflict: 'STALE_WRITE or SHOW_NOT_OPEN',
    handler: (req) => s.close(req.ctx, req.params.id, req.body),
  },
  {
    method: 'post',
    path: '/:id/cancel',
    perm: [S, edit],
    schema: v.cancel,
    operationId: 'cancelShow',
    summary:
      'Cancel a show, an opened one at most 24 hours after its end. Holds end. With confirmed bookings it needs cancelBookings: true and Bookings:edit, and cancels them too; money is given back at the box office',
    response: 'ShowDetail',
    conflict: 'STALE_WRITE or CONFLICT (SHOW_CANCELLED, SHOW_ENDED, or HAS_BOOKINGS with details.bookings)',
    handler: (req) => s.cancel(req.ctx, req.params.id, req.body),
  },
  {
    method: 'put',
    path: '/:id/sales',
    perm: [S, edit],
    schema: v.sales,
    operationId: 'updateShowSales',
    summary:
      'Change the prices and sales channels of an open show that has not ended. 422 as when opening it. Changed prices need Pricing:edit as well; for a first price the right to create prices is enough',
    response: 'ShowDetail',
    conflict: 'STALE_WRITE or SHOW_NOT_OPEN',
    unprocessable: 'PRICES_MISSING or TAX_REFUSED (details.categories), or the tax problem as details.reason',
    handler: (req) => s.updateSales(req.ctx, req.params.id, req.body),
  },
];

const int = { type: 'integer' };
const nint = { type: 'integer', nullable: true };
const str = { type: 'string' };
const nstr = { type: 'string', nullable: true };
const bool = { type: 'boolean' };
const dt = { type: 'string', format: 'date-time' };
const ndt = { ...dt, nullable: true };
const obj = (properties) => ({ type: 'object', required: Object.keys(properties), properties });
const arrayOf = (name) => ({ type: 'array', items: { $ref: `#/components/schemas/${name}` } });
const show = {
  id: int,
  cinemaId: int,
  screenId: int,
  screenName: str,
  movieId: int,
  movieTitle: str,
  languageId: int,
  movieFormatId: int,
  soundFormatId: nint,
  censorRatingId: int,
  screenLayoutId: { ...nint, description: 'the layout version it sells; null until opened' },
  businessDate: { type: 'string', format: 'date' },
  time: { ...str, description: 'HH:mm on the cinema clock' },
  startsAtUtc: dt,
  endsAtUtc: { ...dt, description: 'start + trailers + film + interval; cleaning comes after it' },
  durationMinutes: int,
  intervalMinutes: int,
  endCreditMinutes: nint,
  trailerMinutes: int,
  cleaningMinutes: int,
  bookingOpensAtUtc: ndt,
  bookingClosesMinutes: int,
  status: { type: 'string', enum: Object.values(SHOW_STATUS) },
  isSpecialShow: bool,
  isPaidPreview: bool,
  openedAtUtc: ndt,
  cancelledAtUtc: ndt,
  remarks: nstr,
  rowVersion: str,
};
const SCHEMAS = {
  Show: obj(show),
  ShowPage: pageOf('Show'),
  ShowPrice: obj({ seatCategoryId: int, pricePaise: nint, price3dPaise: nint }),
  ShowSalesChannel: obj({
    salesChannelId: int,
    name: str,
    code: str,
    channelType: str,
    isAvailable: { ...bool, description: 'active, sells tickets, and the film is allowed on it' },
    isOpen: bool,
  }),
  ShowDetail: obj({ ...show, prices: arrayOf('ShowPrice'), salesChannels: arrayOf('ShowSalesChannel') }),
  PriceChange: obj({
    id: int,
    seatCategoryId: int,
    oldPricePaise: nint,
    newPricePaise: nint,
    oldPrice3dPaise: nint,
    newPrice3dPaise: nint,
    source: { type: 'string', enum: Object.values(PRICE_SOURCE) },
    changedByUserId: nint,
    changedAtUtc: dt,
  }),
  PriceChangePage: cursorPageOf('PriceChange'),
  CopyShowsResult: obj({
    items: {
      type: 'array',
      items: obj({
        sourceShowId: int,
        businessDate: { type: 'string', format: 'date' },
        screenId: int,
        time: str,
        id: { ...nint, description: 'the new draft; null when skipped' },
        error: {
          type: 'object',
          nullable: true,
          required: ['code', 'message', 'details'],
          properties: {
            code: str,
            message: str,
            details: { nullable: true, description: 'what adding this show by hand would have answered' },
          },
        },
      }),
    },
  }),
  OpenShowsResult: obj({
    items: {
      type: 'array',
      items: obj({
        id: int,
        opened: bool,
        error: {
          type: 'object',
          nullable: true,
          required: ['code', 'message', 'details'],
          properties: { code: str, message: str, details: { type: 'object', nullable: true } },
        },
      }),
    },
  }),
};

/** @param {{ procedures: object }} deps the client's procedures, for the tax check of prices */
const table = ({ procedures }) =>
  routeTable({ base: BASE, tag: 'Shows', routes: routes(createShowSales({ procedures })) });
const mountShows = (app, { procedures, ...guards }) => table({ procedures }).mount(app, guards);
const showsOpenApi = () => ({ paths: table({ procedures: { hasTax: false } }).openapi(), schemas: SCHEMAS });

module.exports = { mountShows, showsOpenApi };
