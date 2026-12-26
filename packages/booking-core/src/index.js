'use strict';
// The booking engine (docs/booking-engine.md): the booking and partner services both sell through it, so there
// is one set of rules and one order of locks.
const { createQuote } = require('./quote');
const { createHold } = require('./hold');
const { claim } = require('./claim');
const { release } = require('./release');
const { extend } = require('./extend');
const { getHold } = require('./holdView');
const { confirm, NoBookingError, OUTCOMES } = require('./confirm');
const { applyVoucher, removeVoucher } = require('./voucher');
const { createGatewaySecrets } = require('@cbp/common/gatewaySecrets');
const { settle } = require('./settle');
const { createPayments, assertPaymentTimes, PAYMENT_STATES } = require('./payment');
const { createWebhooks } = require('./webhooks');
const { createPaymentJobs } = require('./paymentJobs');
const { createGateways } = require('./payments');
const { createBookingView } = require('./bookingView');
const { createTickets } = require('./ticket');
const { showLayout, showStatus } = require('./availability');
const { listShows } = require('./showList');
const { RELEASE_EXPIRED_HOLDS, endExpiredHolds } = require('./expiry');
const { countBookings, endShowSales } = require('./cancelShow');
const { retryRefund, settleRefundOutside } = require('./staffRefunds');
const { createEmailJobs } = require('./messages/send');
const { renderMessage, sampleOf } = require('./messages/templates');
const { qrPng, logoPng } = require('./messages/images');
const { settingKeyOf, SETTING_KEYS, isOn, valueOf } = require('./messages/switches');

/**
 * @param {{ procedures: { hasTax: boolean, taxBreakup: Function }, env: object, gateways?: object }} deps
 *   procedures: createClientProcedures(env); env: validated config with parts.credentials, parts.gateway and
 *   parts.payments; gateways: only tests give their own
 */
function createBooking({ procedures, env, gateways = createGateways(env) }) {
  const quote = createQuote({ procedures });
  const secrets = createGatewaySecrets(env);
  return {
    quote,
    claim,
    hold: createHold({ quote, claim }),
    release,
    extend,
    applyVoucher,
    removeVoucher,
    getHold,
    confirm,
    settle,
    ...createPayments({ gateways, secrets, env }),
    receiveWebhook: createWebhooks({ gateways, secrets, env }).receiveWebhook,
    ...createBookingView(createTickets(env)),
    listShows,
    showLayout,
    showStatus,
  };
}

/** The jobs of the booking service that call the gateway. */
const paymentJobs = (env, gateways = createGateways(env)) =>
  createPaymentJobs({ gateways, secrets: createGatewaySecrets(env), env });

module.exports = {
  createBooking,
  paymentJobs,
  assertPaymentTimes: (env) => assertPaymentTimes(env, createGateways(env)),
  PAYMENT_STATES,
  NoBookingError,
  OUTCOMES,
  RELEASE_EXPIRED_HOLDS,
  endExpiredHolds,
  countBookings,
  endShowSales,
  retryRefund,
  settleRefundOutside,
  createEmailJobs,
  messages: { renderMessage, sampleOf, qrPng, logoPng, settingKeyOf, SETTING_KEYS, isOn, valueOf },
};
