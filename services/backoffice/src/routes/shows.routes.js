'use strict';
// /api/admin/shows — the schedule (docs/backoffice.md → Scheduling). Module Schedules; prices need Pricing too.
const { MODULES, ACTIONS, SHOW_STATUS, PRICE_SOURCE } = require('@cbp/common/constants');
const { routeTable, pageOf, cursorPageOf } = require('../http/routeTable');
const service = require('../services/shows.service');
const { shows: v } = require('../validators/shows.validators');

const { read, create, edit } = ACTIONS;
const S = MODULES.Schedules;
const BASE = '/api/admin/shows';
const OVERLAP = 'SHOW_OVERLAP (details.shows: the shows in the way)';

const table = routeTable({
  base: BASE,
  tag: 'Shows',
  routes: [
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
        'Add a show as a draft. The server works out the start and end from the business date, the time and the film. Prices need Pricing:edit as well',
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
        'Change a draft show, its prices and channels included; send its rowVersion. Changed prices need Pricing:edit as well',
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
  ],
});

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
  bookingClosesMinutesBefore: int,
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
};

const mountShows = (app, guards) => table.mount(app, guards);
const showsOpenApi = () => ({ paths: table.openapi(), schemas: SCHEMAS });

module.exports = { mountShows, showsOpenApi };
