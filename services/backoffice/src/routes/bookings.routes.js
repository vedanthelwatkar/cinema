'use strict';
// /api/admin/bookings, /refunds and /payments: what staff see of a sale, and what they may do about money that did not
// go back (docs/backoffice.md → Bookings and refunds).
const {
  MODULES,
  ACTIONS,
  BOOKING_STATUS,
  PAYMENT_PROVIDERS,
  PAYMENT_STATUS,
  PAYMENT_OUTCOMES,
  REFUND_REASONS,
  REFUND_STATUS,
} = require('@cbp/common/constants');
const { routeTable, pageOf } = require('@cbp/common/http/routeTable');
const { ref } = require('@cbp/common/http/joiOpenApi');
const { respondIdempotent } = require('@cbp/common/idempotency');
const { createBookings } = require('../services/bookings.service');
const v = require('../validators/bookings.validators');

const { Bookings, Refunds } = MODULES;
const { read, edit } = ACTIONS;

/** Runs a write and stores its answer with the Idempotency-Key, in one transaction. */
const answerOf = (req, res) => (fn) => respondIdempotent(req, res, 200, fn);

const tables = (s) => [
  routeTable({
    base: '/api/admin/bookings',
    tag: 'Bookings',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [Bookings, read],
        schema: v.searchBookings,
        operationId: 'searchBookings',
        summary:
          'Bookings by mobile number, booking code or show (one at least), newest first; only of the caller’s cinemas. Mobile and email are shortened without Bookings:edit',
        response: 'BookingPage',
        handler: (req) => s.searchBookings(req.ctx, req.query),
      },
      {
        method: 'get',
        path: '/:id',
        perm: [Bookings, read],
        schema: v.getBooking,
        operationId: 'getBooking',
        summary: 'One booking with its seats, and every payment for it with its refund',
        response: 'BookingDetail',
        handler: (req) => s.getBooking(req.ctx, req.params.id),
      },
    ],
  }),
  routeTable({
    base: '/api/admin/refunds',
    tag: 'Refunds',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [Refunds, read],
        schema: v.listRefunds,
        operationId: 'listRefunds',
        summary:
          'Refunds of one status, newest first; without a status the ones that need attention: failed, or five failed tries and still tried; only of the caller’s cinemas. Mobile and email are shortened without Refunds:edit',
        response: 'RefundPage',
        handler: (req) => s.listRefunds(req.ctx, req.query),
      },
      {
        method: 'post',
        path: '/:id/retry',
        perm: [Refunds, edit],
        schema: v.retryRefund,
        idempotent: true,
        operationId: 'retryRefund',
        summary: 'Send a FAILED refund to the gateway once more, as a new attempt; audited',
        response: 'RefundResult',
        conflict: 'CONFLICT (REFUND_CHANGED, OTHER_ENVIRONMENT), IDEMPOTENCY_KEY_REUSED',
        handler: (req, res) => s.retryRefund(req.ctx, req.params.id, req.body, answerOf(req, res)),
      },
      {
        method: 'post',
        path: '/:id/settle-outside',
        perm: [Refunds, edit],
        schema: v.settleRefundOutside,
        idempotent: true,
        operationId: 'settleRefundOutside',
        summary: 'Say that the money of a FAILED refund went back another way. Final; audited',
        response: 'RefundResult',
        conflict: 'CONFLICT (REFUND_CHANGED), IDEMPOTENCY_KEY_REUSED',
        handler: (req, res) => s.settleRefundOutside(req.ctx, req.params.id, req.body, answerOf(req, res)),
      },
    ],
  }),
  routeTable({
    base: '/api/admin/payments',
    tag: 'Refunds',
    routes: [
      {
        method: 'get',
        path: '/needing-attention',
        perm: [Refunds, read],
        schema: v.listPaymentsNeedingAttention,
        operationId: 'listPaymentsNeedingAttention',
        summary:
          'Payments that failed to be checked or settled five times or more and are still tried, newest first; only of the caller’s cinemas',
        response: 'PaymentAttentionPage',
        handler: (req) => s.listPaymentsNeedingAttention(req.ctx, req.query),
      },
    ],
  }),
];

const text = { type: 'string' };
const orNull = (schema) => ({ ...schema, nullable: true });
const time = { type: 'string', format: 'date-time' };
const whole = { type: 'integer' };
const oneOf = (values) => ({ type: 'string', enum: Object.values(values) });
const object = (properties) => ({ type: 'object', required: Object.keys(properties), properties });

const captured = {
  capturedPaise: { ...orNull(whole), description: 'In the smallest unit of capturedCurrency' },
  capturedCurrency: orNull(text),
};
const gatewayIds = { gatewayOrderId: orNull(text), gatewayPaymentId: orNull(text) };
const context = {
  booking: { ...object({ id: text, bookingCode: text }), nullable: true },
  customer: ref('BookingCustomer'),
  show: ref('BookingShow'),
};
const booking = {
  id: text,
  bookingCode: text,
  status: oneOf(BOOKING_STATUS),
  seatCount: whole,
  totalPaise: { ...whole, description: 'The seats, before a voucher' },
  discountPaise: { ...whole, description: 'What a voucher took off; the customer paid the rest' },
  confirmedAtUtc: time,
  channel: text,
  partner: orNull(text),
  customer: ref('BookingCustomer'),
  show: ref('BookingShow'),
};
const breakup = [
  'netPaise',
  'cgstPaise',
  'sgstPaise',
  'serviceChargePaise',
  'tmcPaise',
  'cessPaise',
  'lbetPaise',
];

const SCHEMAS = {
  BookingShow: object({
    id: whole,
    movie: text,
    cinemaId: whole,
    cinema: text,
    screen: text,
    startsAtUtc: time,
    timeZone: { ...text, description: 'IANA name' },
  }),
  BookingCustomer: object({ name: orNull(text), mobile: orNull(text), email: orNull(text) }),
  Booking: object(booking),
  BookingPage: pageOf('Booking'),
  BookingSeat: object({
    seatId: whole,
    label: text,
    category: text,
    pricePaise: whole,
    rebatePaise: whole,
    payablePaise: whole,
    breakup: object(Object.fromEntries(breakup.map((k) => [k, whole]))),
  }),
  BookingPayment: object({
    id: text,
    provider: oneOf(PAYMENT_PROVIDERS),
    status: oneOf(PAYMENT_STATUS),
    outcome: orNull(oneOf(PAYMENT_OUTCOMES)),
    reason: orNull(oneOf(REFUND_REASONS)),
    amountPaise: whole,
    ...captured,
    method: orNull(text),
    reference: orNull(text),
    ...gatewayIds,
    createdAtUtc: time,
    refund: {
      ...object({
        id: text,
        status: oneOf(REFUND_STATUS),
        amountPaise: whole,
        settledOutsideRef: orNull(text),
        completedAtUtc: orNull(time),
      }),
      nullable: true,
    },
  }),
  BookingDetail: object({
    ...booking,
    voucherCode: orNull(text),
    partnerRef: orNull(text),
    checkedInAtUtc: orNull(time),
    cancelledAtUtc: orNull(time),
    cancelReason: orNull(text),
    seller: object({ legalName: orNull(text), gstin: orNull(text) }),
    seats: { type: 'array', items: ref('BookingSeat') },
    payments: { type: 'array', items: ref('BookingPayment') },
  }),
  Refund: object({
    id: text,
    status: oneOf(REFUND_STATUS),
    attempt: { ...whole, description: 'Send it back with a decision about this refund' },
    amountPaise: { ...whole, description: 'In the smallest unit of currency' },
    currency: orNull(text),
    reason: oneOf(REFUND_REASONS),
    failedTries: { ...whole, description: 'Times in a row the gateway could not be asked' },
    canRetry: { type: 'boolean', description: 'FAILED, and of an account this installation sends for' },
    settledOutsideRef: orNull(text),
    method: orNull(text),
    ...gatewayIds,
    createdAtUtc: time,
    updatedAtUtc: time,
    completedAtUtc: orNull(time),
    ...context,
  }),
  RefundPage: pageOf('Refund'),
  RefundResult: object({ id: text, status: oneOf(REFUND_STATUS), attempt: whole }),
  PaymentAttention: object({
    id: text,
    status: oneOf(PAYMENT_STATUS),
    outcome: orNull(oneOf(PAYMENT_OUTCOMES)),
    isMoneySeen: { type: 'boolean', description: 'The gateway has shown money for it' },
    amountPaise: whole,
    ...captured,
    failedTries: whole,
    ...gatewayIds,
    createdAtUtc: time,
    nextCheckAtUtc: time,
    ...context,
  }),
  PaymentAttentionPage: pageOf('PaymentAttention'),
};

function mountBookings(app, { env, ...deps }) {
  for (const table of tables(createBookings({ env }))) table.mount(app, deps);
}

/** OpenAPI from the same Joi schemas. */
const bookingsOpenApi = () => ({
  paths: Object.assign({}, ...tables({}).map((t) => t.openapi())),
  schemas: SCHEMAS,
});

module.exports = { mountBookings, bookingsOpenApi };
