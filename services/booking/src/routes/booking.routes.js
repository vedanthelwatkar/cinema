'use strict';
const { routeTable, pageOf } = require('@cbp/common/http/routeTable');
const { respondIdempotent } = require('@cbp/common/idempotency');
const { addressKey } = require('@cbp/common/rateLimiters');
const { ref } = require('@cbp/common/http/joiOpenApi');
const {
  SHOW_STATUS,
  HOLD_STATUS,
  BOOKING_STATUS,
  SEAT_TYPES,
  REFUND_REASONS,
} = require('@cbp/common/constants');
const { PAYMENT_STATES } = require('@cbp/booking-core');
const v = require('../validators/booking.validators');

const sessionsTable = (sessions) =>
  routeTable({
    base: '/api/booking/sessions',
    tag: 'Sessions',
    routes: [
      {
        method: 'post',
        path: '/',
        perm: 'public',
        // No Idempotency-Key: there is nobody yet to keep it for, and a second session does no harm.
        created: true,
        limit: true,
        operationId: 'startGuestSession',
        summary: 'Start buying without an account: a token for holding seats, valid for 24 hours',
        response: 'GuestSession',
        handler: (req) => sessions.start(req.ctx, addressKey(req)),
      },
    ],
  });

const showsTable = (booking) =>
  routeTable({
    base: '/api/booking/shows',
    tag: 'Shows',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: 'public',
        schema: v.listShows,
        limit: true,
        operationId: 'listShows',
        summary:
          'Shows on sale on a business date by start time, with prices and seats left; send cinemaId, movieId or both',
        response: pageOf('ShowOnSale'),
        handler: (req) => booking.listShows(req.ctx, req.query),
      },
      {
        method: 'get',
        path: '/:showId/layout',
        perm: 'public',
        schema: v.oneShow,
        operationId: 'getShowLayout',
        summary:
          'The seat map of a show without prices or availability; answers 304 to a matching If-None-Match',
        response: 'ShowLayout',
        handler: (req, res) => {
          // The seats never change while the show is on sale; a category's name, colour or icon can.
          res.set('Cache-Control', 'private, max-age=300');
          return booking.showLayout(req.ctx, req.params.showId);
        },
      },
      {
        method: 'get',
        path: '/:showId/status',
        perm: 'public',
        schema: v.oneShow,
        operationId: 'getShowStatus',
        summary: 'Which seats can be had now, one letter per seat in the order of the layout, and the prices',
        response: 'ShowStatus',
        handler: (req) => booking.showStatus(req.ctx, req.params.showId),
      },
    ],
  });

const holdsTable = (booking) =>
  routeTable({
    base: '/api/booking/holds',
    tag: 'Holds',
    routes: [
      {
        method: 'post',
        path: '/',
        perm: 'guest',
        schema: v.hold,
        created: true,
        limit: true,
        idempotent: true,
        operationId: 'holdSeats',
        summary:
          'Hold seats for a few minutes, with price and tax per seat; replaces the guest’s earlier hold of the same show. 503 with details.reason HOLD_IN_PROGRESS: another hold of the same guest or address is being made, try again',
        response: 'Hold',
        conflict:
          'SEATS_UNAVAILABLE (details.seats, or details.reason QUOTA or NOT_OPEN_YET), SHOW_NOT_OPEN, PRICE_MISMATCH, CONFLICT (details.reason CHANNEL_CLOSED, TOO_MANY_HELD, HELD_TOO_LONG or PAYMENT_IN_PROGRESS), IDEMPOTENCY_KEY_REUSED or IDEMPOTENCY_IN_PROGRESS',
        unprocessable: 'UNPROCESSABLE (details.reason COUPLE_SEATS, TAX_UNAVAILABLE or ZERO_TOTAL)',
        handler: (req, res) =>
          booking.hold(req.ctx, req.body, (claim) => respondIdempotent(req, res, 201, claim)),
      },
      {
        method: 'get',
        path: '/:holdId',
        perm: 'guest',
        schema: v.oneHold,
        operationId: 'getHold',
        summary: 'One of the guest’s own holds',
        response: 'Hold',
        handler: (req) => booking.getHold(req.ctx, req.params.holdId),
      },
      {
        method: 'post',
        path: '/:holdId/extend',
        perm: 'guest',
        schema: v.oneHold,
        idempotent: true,
        operationId: 'extendHold',
        summary:
          'Hold the same seats up to 10 minutes longer; once per hold on the website. 503 with details.reason HOLD_IN_PROGRESS: try again',
        response: 'Hold',
        conflict:
          'HOLD_EXPIRED, SHOW_NOT_OPEN, CONFLICT (details.reason EXTENSION_LIMIT, HELD_TOO_LONG, PAYMENT_IN_PROGRESS or CHANNEL_CLOSED), IDEMPOTENCY_KEY_REUSED or IDEMPOTENCY_IN_PROGRESS',
        handler: (req, res) =>
          booking.extend(req.ctx, req.params.holdId, (extend) => respondIdempotent(req, res, 200, extend)),
      },
      {
        method: 'post',
        path: '/:holdId/payment',
        perm: 'guest',
        schema: v.startPayment,
        limit: true,
        idempotent: true,
        operationId: 'startPayment',
        summary:
          'Start paying for the held seats, or go on with the payment that runs; the seats stay held while it can be paid. Answers with the payment to ask for (GET /payments/{paymentId}), or with the booking when the seats are paid already or a voucher covers the whole price. 503 with details.reason PAYMENT_IN_PROGRESS, GATEWAY or NO_PAYMENT_ACCOUNT: try again with the same key',
        response: 'StartedPayment',
        conflict:
          'HOLD_EXPIRED, SHOW_NOT_OPEN, CONFLICT (details.reason HELD_TOO_LONG), IDEMPOTENCY_KEY_REUSED or IDEMPOTENCY_IN_PROGRESS',
        unprocessable:
          'UNPROCESSABLE (details.reason PAYMENT_REFUSED): the gateway takes no payment with these details; the seats are free again. VOUCHER_INVALID (details.reason CUSTOMER_LIMIT): this mobile number has used the voucher as often as allowed; remove it and send a new Idempotency-Key to go on',
        handler: (req, res) =>
          booking.startPayment(
            req.ctx,
            req.params.holdId,
            req.body,
            { protocol: req.protocol, host: req.get('host') },
            (stored) => respondIdempotent(req, res, 200, stored),
          ),
      },
      {
        method: 'delete',
        path: '/:holdId',
        perm: 'guest',
        schema: v.oneHold,
        idempotent: true,
        operationId: 'releaseHold',
        summary: 'Give the seats back; a hold that has ended already is answered as it is',
        response: 'Hold',
        conflict: 'IDEMPOTENCY_KEY_REUSED or IDEMPOTENCY_IN_PROGRESS',
        handler: (req, res) =>
          booking.release(req.ctx, req.params.holdId, (release) => respondIdempotent(req, res, 200, release)),
      },
    ],
  });

// A table of its own, because trying codes has limits of its own.
const vouchersTable = (booking) =>
  routeTable({
    base: '/api/booking/holds',
    tag: 'Holds',
    routes: [
      {
        method: 'put',
        path: '/:holdId/voucher',
        perm: 'guest',
        schema: v.applyVoucher,
        limit: true,
        idempotent: true,
        operationId: 'applyVoucher',
        summary:
          'Use a voucher code for the held seats, in place of the one before; the answer has the discount and what is left to pay. When nothing is left, POST …/payment answers with the booking at once. 503 with details.reason VOUCHER_IN_USE: try again',
        response: 'Hold',
        conflict:
          'HOLD_EXPIRED, CONFLICT (details.reason PAYMENT_IN_PROGRESS), IDEMPOTENCY_KEY_REUSED or IDEMPOTENCY_IN_PROGRESS',
        unprocessable:
          'VOUCHER_INVALID (details.reason NOT_FOUND, EXPIRED, NOT_FOR_BOOKING, MIN_ORDER with details.minOrderPaise, or USED_UP)',
        handler: (req, res) =>
          booking.applyVoucher(req.ctx, req.params.holdId, req.body.code, (apply) =>
            respondIdempotent(req, res, 200, apply),
          ),
      },
      {
        method: 'delete',
        path: '/:holdId/voucher',
        perm: 'guest',
        schema: v.oneHold,
        idempotent: true,
        operationId: 'removeVoucher',
        summary: 'Take the voucher off the held seats again; the code can then be used for others',
        response: 'Hold',
        conflict:
          'HOLD_EXPIRED, CONFLICT (details.reason PAYMENT_IN_PROGRESS), IDEMPOTENCY_KEY_REUSED or IDEMPOTENCY_IN_PROGRESS',
        handler: (req, res) =>
          booking.removeVoucher(req.ctx, req.params.holdId, (remove) =>
            respondIdempotent(req, res, 200, remove),
          ),
      },
    ],
  });

const paymentsTable = (booking) =>
  routeTable({
    base: '/api/booking/payments',
    tag: 'Payments',
    routes: [
      {
        method: 'get',
        path: '/:paymentId',
        perm: 'guest',
        schema: v.onePayment,
        limit: true,
        operationId: 'getPayment',
        summary:
          'How one of the guest’s own payments stands. Asks the gateway, at most every 3 seconds: ask again every 3 seconds until the state is BOOKED, REFUND_DUE or ENDED',
        response: 'Payment',
        handler: (req) => booking.getPayment(req.ctx, req.params.paymentId, addressKey(req)),
      },
    ],
  });

const bookingsTable = (booking) =>
  routeTable({
    base: '/api/booking/bookings',
    tag: 'Bookings',
    routes: [
      {
        method: 'get',
        path: '/:bookingId',
        perm: 'guest',
        schema: v.oneBooking,
        operationId: 'getBooking',
        summary: 'One of the guest’s own bookings: the ticket, with its code and the text of its QR code',
        response: 'Booking',
        handler: (req) => booking.getBooking(req.ctx, req.params.bookingId),
      },
    ],
  });

const int = { type: 'integer' };
const text = { type: 'string' };
const flag = { type: 'boolean' };
const utc = { type: 'string', format: 'date-time' };
const uuid = { type: 'string', format: 'uuid' };
const orNull = (schema) => ({ ...schema, nullable: true });
const listOf = (items) => ({ type: 'array', items });
const object = (properties) => ({ type: 'object', required: Object.keys(properties), properties });

const AMOUNTS = {
  totalPaise: { ...int, description: 'the seats, before a voucher' },
  discountPaise: { ...int, description: 'what the voucher takes off; 0 without one' },
  toPayPaise: int,
  voucherCode: orNull(text),
};

const SCHEMAS = {
  GuestSession: object({ token: text, expiresAtUtc: utc }),
  ShowOnSale: object({
    id: int,
    cinema: object({ id: int, name: text, timeZone: text }),
    screen: text,
    movie: object({ id: int, title: text }),
    language: text,
    format: text,
    censorRating: object({ code: text, minAge: orNull(int) }),
    businessDate: { type: 'string', format: 'date' },
    startsAtUtc: utc,
    endsAtUtc: utc,
    bookingOpensAtUtc: orNull(utc),
    onSale: { ...flag, description: 'whether seats can be held now' },
    seatsLeft: { ...int, description: 'what this channel may still sell' },
    categories: listOf(
      object({
        seatCategoryId: int,
        name: text,
        colorHex: text,
        pricePaise: orNull(int),
        opensAtUtc: { ...orNull(utc), description: 'set while the category is not open on this channel yet' },
        seatsLeft: int,
      }),
    ),
  }),
  ShowLayout: object({
    showId: int,
    layoutId: int,
    grid: object({ rows: int, cols: int }),
    categories: listOf(object({ id: int, name: text, colorHex: text, iconSha256: orNull(text) })),
    seats: {
      ...listOf(listOf({ oneOf: [int, text] })),
      description: 'one row per seat: [seatId, x, y, index in categories, label]',
      example: [[1201, 0, 0, 0, 'A1']],
    },
    seatTypes: {
      type: 'object',
      additionalProperties: { type: 'string', enum: Object.values(SEAT_TYPES) },
      description: 'by seat id, only for seats that are not NORMAL',
      example: { 1201: SEAT_TYPES.WHEELCHAIR },
    },
    couples: {
      type: 'object',
      additionalProperties: int,
      description: 'by seat id: seats with the same number are sold together',
      example: { 1202: 1, 1203: 1 },
    },
  }),
  ShowStatus: object({
    showId: int,
    layoutId: int,
    onSale: {
      ...flag,
      description: `false for example before booking opens; the show is ${SHOW_STATUS.OPEN}`,
    },
    seats: {
      ...text,
      description: 'letter n is seat n of the layout: A can be had, T taken, B broken',
      example: 'AATB',
    },
    categories: listOf(
      object({ seatCategoryId: int, pricePaise: orNull(int), opensAtUtc: orNull(utc), soldOut: flag }),
    ),
  }),
  HeldSeat: object({
    seatId: int,
    label: text,
    seatCategoryId: int,
    category: text,
    pricePaise: int,
    rebatePaise: int,
    payablePaise: int,
    breakup: object({
      netPaise: int,
      cgstPaise: int,
      sgstPaise: int,
      serviceChargePaise: int,
      tmcPaise: int,
      cessPaise: int,
      lbetPaise: int,
    }),
  }),
  Hold: object({
    id: { type: 'string', format: 'uuid' },
    showId: int,
    status: { type: 'string', enum: Object.values(HOLD_STATUS) },
    expiresAtUtc: utc,
    ...AMOUNTS,
    seats: listOf(ref('HeldSeat')),
  }),
  StartedPayment: object({
    paymentId: orNull(uuid),
    bookingId: { ...orNull(uuid), description: 'set instead of paymentId when the seats are paid already' },
  }),
  Payment: object({
    id: uuid,
    state: {
      type: 'string',
      enum: Object.values(PAYMENT_STATES),
      description:
        'WAITING: not paid yet; PROCESSING: paid, the ticket is being made; BOOKED: bookingId has the ticket; REFUND_DUE: paid, but no ticket, the money goes back; ENDED: not paid, and it can’t be any more',
    },
    refundReason: orNull({ type: 'string', enum: [...Object.values(REFUND_REASONS), null] }),
    amountPaise: int,
    expiresAtUtc: { ...utc, description: 'until when it can be paid' },
    bookingId: orNull(uuid),
    checkout: {
      ...orNull(object({ provider: text, paymentSessionId: text, mode: text })),
      description:
        'what the gateway’s page needs. Null when it can’t be paid, and when the gateway was asked less than 3 seconds ago or didn’t answer: ask again while the state is WAITING',
    },
  }),
  Booking: object({
    id: { type: 'string', format: 'uuid' },
    bookingCode: { ...text, description: 'for reading out and typing in', example: '7K2M9QX4TB' },
    qr: { ...text, description: 'the text to draw as a QR code' },
    status: { type: 'string', enum: Object.values(BOOKING_STATUS) },
    confirmedAtUtc: utc,
    cancelledAtUtc: orNull(utc),
    ...AMOUNTS,
    show: object({
      id: int,
      movie: text,
      language: text,
      format: text,
      censorRating: text,
      cinema: text,
      screen: text,
      startsAtUtc: utc,
      timeZone: text,
    }),
    seller: object({ legalName: orNull(text), gstin: orNull(text) }),
    seats: listOf(ref('HeldSeat')),
  }),
};

module.exports = {
  sessionsTable,
  showsTable,
  holdsTable,
  vouchersTable,
  paymentsTable,
  bookingsTable,
  SCHEMAS,
};
