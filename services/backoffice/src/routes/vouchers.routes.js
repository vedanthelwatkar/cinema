'use strict';
// /api/admin/vouchers: vouchers, their codes and where they were used (docs/backoffice.md → Vouchers).
const {
  MODULES,
  ACTIONS,
  BOOKING_STATUS,
  VOUCHER_CODE_TYPES,
  VOUCHER_DISCOUNT_TYPES,
} = require('@cbp/common/constants');
const { routeTable, pageOf } = require('@cbp/common/http/routeTable');
const { createRouter } = require('@cbp/common/http/createRouter');
const { err } = require('@cbp/common/http/joiOpenApi');
const { authorize } = require('@cbp/common/auth/middleware');
const { validate } = require('@cbp/common/validate');
const { createVouchers } = require('../services/vouchers.service');
const v = require('../validators/vouchers.validators');

const BASE = '/api/admin/vouchers';
const { Vouchers } = MODULES;
const { read, create, edit } = ACTIONS;

const table = (s) =>
  routeTable({
    base: BASE,
    tag: 'Vouchers',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [Vouchers, read],
        schema: v.list,
        operationId: 'listVouchers',
        summary: 'Vouchers, newest first; q finds part of the name or a whole code',
        response: 'VoucherPage',
        handler: (req) => s.listVouchers(req.ctx, req.query),
      },
      {
        method: 'get',
        path: '/:id',
        perm: [Vouchers, read],
        schema: v.get,
        operationId: 'getVoucher',
        summary: 'One voucher with what it is limited to; generated codes are only in the download',
        response: 'VoucherDetail',
        handler: (req) => s.getVoucher(req.ctx, req.params.id),
      },
      {
        method: 'post',
        path: '/',
        created: true,
        perm: [Vouchers, create],
        schema: v.create,
        operationId: 'createVoucher',
        summary:
          'A voucher with one shared code, or with generated codes that are good for one booking each; head office only',
        response: 'VoucherDetail',
        conflict: 'DUPLICATE (name, code)',
        handler: (req) => s.createVoucher(req.ctx, req.body),
      },
      {
        method: 'put',
        path: '/:id',
        perm: [Vouchers, edit],
        schema: v.update,
        operationId: 'updateVoucher',
        summary:
          'Change the rules; seats held with the voucher already keep their discount; head office only',
        response: 'VoucherDetail',
        conflict: 'STALE_WRITE, DUPLICATE (name)',
        handler: (req) => s.updateVoucher(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/:id/codes',
        perm: [Vouchers, edit],
        schema: v.addCodes,
        operationId: 'addVoucherCodes',
        summary: `Generate more codes, at most ${v.MAX_CODES} for one voucher; head office only`,
        response: 'VoucherDetail',
        conflict: 'STALE_WRITE, CONFLICT (SHARED_CODE)',
        handler: (req) => s.addCodes(req.ctx, req.params.id, req.body),
      },
      {
        method: 'get',
        path: '/:id/usage',
        perm: [Vouchers, read],
        schema: v.usage,
        operationId: 'listVoucherUsage',
        summary:
          'The bookings made with a voucher, newest first, cancelled ones too; only of the caller’s cinemas',
        response: 'VoucherUsagePage',
        handler: (req) => s.listUsage(req.ctx, req.params.id, req.query),
      },
      ...['activate', 'deactivate'].map((verb) => ({
        method: 'post',
        path: `/:id/${verb}`,
        perm: [Vouchers, edit],
        schema: v.toggle,
        operationId: `${verb}Voucher`,
        summary:
          verb === 'activate'
            ? 'Accept the codes of this voucher; head office only'
            : 'Accept its codes no more; seats held with it already keep their discount; head office only',
        response: 'VoucherDetail',
        conflict: 'STALE_WRITE',
        handler: (req) => s[`${verb}Voucher`](req.ctx, req.params.id, req.body),
      })),
    ],
  });

const text = { type: 'string' };
const time = { type: 'string', format: 'date-time' };
const whole = { type: 'integer' };
const orNull = (schema) => ({ ...schema, nullable: true });
const idsOf = (what) => ({ type: 'array', items: whole, description: `empty = every ${what}` });
const object = (properties) => ({ type: 'object', required: Object.keys(properties), properties });

const voucher = {
  id: whole,
  name: text,
  codeType: { type: 'string', enum: Object.values(VOUCHER_CODE_TYPES) },
  code: { ...orNull(text), description: 'the shared code; null for generated ones' },
  codeCount: whole,
  usedCount: { ...whole, description: 'bookings made with it, in every cinema' },
  discountType: { type: 'string', enum: Object.values(VOUCHER_DISCOUNT_TYPES) },
  valuePaise: orNull(whole),
  percentBps: { ...orNull(whole), description: '1000 = 10 %' },
  maxDiscountPaise: orNull(whole),
  minOrderPaise: orNull(whole),
  validFromUtc: time,
  validToUtc: time,
  usesPerCode: { ...orNull(whole), description: 'null = no limit' },
  perCustomerLimit: { ...orNull(whole), description: 'per mobile number; null = no limit' },
  isActive: { type: 'boolean' },
  createdAtUtc: time,
  updatedAtUtc: time,
  rowVersion: text,
};
const usagePage = pageOf('VoucherUse');

const SCHEMAS = {
  Voucher: object(voucher),
  VoucherPage: pageOf('Voucher'),
  VoucherDetail: object({
    ...voucher,
    cinemaIds: idsOf('cinema'),
    movieIds: idsOf('movie'),
    seatCategoryIds: idsOf('seat category'),
  }),
  VoucherUse: object({
    bookingId: text,
    bookingCode: text,
    status: { type: 'string', enum: Object.values(BOOKING_STATUS) },
    code: text,
    cinema: text,
    totalPaise: whole,
    discountPaise: whole,
    confirmedAtUtc: time,
    timeZone: text,
  }),
  VoucherUsagePage: {
    ...usagePage,
    required: [...usagePage.required, 'totalDiscountPaise'],
    properties: { ...usagePage.properties, totalDiscountPaise: whole },
  },
};

function mountVouchers(app, { authenticate, tenantContext }) {
  const vouchers = createVouchers();
  // By hand: it answers with a file. Vouchers:edit, not read: whoever has a code can use it.
  const files = createRouter();
  files.get(
    '/:id/codes/download',
    authenticate,
    tenantContext,
    authorize(Vouchers, edit),
    validate(v.get),
    async (req, res) => {
      const csv = await vouchers.codesFile(req.ctx, req.params.id);
      res.set({
        'Content-Disposition': `attachment; filename="voucher-${req.params.id}-codes.csv"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      res.type('text/csv').status(200).send(csv);
    },
  );
  app.use(BASE, files);
  table(vouchers).mount(app, { authenticate, tenantContext });
}

/** OpenAPI from the same Joi schemas. */
function vouchersOpenApi() {
  const paths = table({}).openapi();
  paths[`${BASE}/{id}/codes/download`] = {
    get: {
      tags: ['Vouchers'],
      operationId: 'downloadVoucherCodes',
      summary:
        'Every code of a voucher as a CSV file, never cached; audited; head office only (Vouchers:edit)',
      parameters: [
        {
          in: 'path',
          name: 'id',
          required: true,
          schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
        },
      ],
      responses: {
        200: {
          description: 'The codes',
          content: { 'text/csv': { schema: { type: 'string', format: 'binary' } } },
        },
        400: err('BadRequest'),
        401: err('Unauthenticated'),
        403: err('Forbidden'),
        404: err('NotFound'),
      },
    },
  };
  return { paths, schemas: SCHEMAS };
}

module.exports = { mountVouchers, vouchersOpenApi };
