'use strict';
// Cashfree Payment Gateway, API version 2026-01-01 (docs/payments.md → Cashfree). Every order and refund is
// addressed by an id we choose: the order id is our receipt, so asking again never makes a second order.
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { ServiceBusyError } = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { assertPaise, formatRupees } = require('@cbp/common/money');
const { GatewayError } = require('./gatewayError');
const { createFetch } = require('./transport');

// Fixed addresses: an account's stored settings can't point the service at another host.
const HOSTS = Object.freeze({
  SANDBOX: 'https://sandbox.cashfree.com/pg',
  PRODUCTION: 'https://api.cashfree.com/pg',
});
const API_VERSION = '2026-01-01';
const ORDER_ID = /^[A-Za-z0-9_-]{3,45}$/;

// An attempt that may still take the money. Unknown words count as open: closing an order too early would give
// the seats away while money is on its way, closing it late only costs another question.
const ENDED_ATTEMPTS = new Set(['SUCCESS', 'FAILED', 'USER_DROPPED', 'VOID', 'CANCELLED']);
const ENDED_ORDERS = new Set(['PAID', 'EXPIRED', 'TERMINATED']);
const REFUND_STATUS = Object.freeze({
  SUCCESS: 'SUCCEEDED',
  PENDING: 'PENDING',
  PENDING_APPROVAL: 'PENDING',
  ONHOLD: 'PENDING',
  CANCELLED: 'FAILED',
  REJECTED: 'FAILED',
});
// Asking for refunds is limited to 30 a minute per account, so an ordinary payment of a moment ago isn't asked about:
// nobody can have sent it back by hand yet. A second or a late one is, because Cashfree returns those itself.
const REFUND_CHECK_AFTER_MS = 5 * 60 * 1000;

const busy = (message) => new ServiceBusyError(message, { reason: 'GATEWAY' }, 5);
/** The company's keys are wrong: the customer hears "try again or pay at the box office", the log names the cause. */
const wrongKeys = (status) =>
  Object.assign(busy('Online payment isn’t available right now. Try again later or buy at the box office.'), {
    cause: new GatewayError('The gateway doesn’t accept the account’s keys.', { status }),
  });

/** Why no answer came, in one word to count log lines by. After `dns` nothing was sent at all. */
function causeOf(err) {
  if (err?.name === 'TimeoutError') return { category: 'timeout', code: null };
  const code = err?.code ?? err?.cause?.code ?? null;
  return { category: ['EAI_AGAIN', 'ENOTFOUND'].includes(code) ? 'dns' : 'network', code };
}

/** Rupees as the gateway writes them (223.6) → paise. More than two decimals is an answer we don't understand. */
function toPaise(amount) {
  const rupees = /^\d+(\.\d+)?$/.test(amount) ? Number(amount) : NaN;
  const paise = Math.round(rupees * 100);
  if (!Number.isSafeInteger(paise) || paise <= 0 || Math.abs(rupees * 100 - paise) > 1e-4)
    throw new GatewayError('The gateway sent an amount we can’t read.');
  return paise;
}
function toCurrency(code) {
  if (!/^[A-Z]{3}$/.test(code)) throw new GatewayError('The gateway sent a currency we can’t read.');
  return code;
}
function toRupees(paise) {
  if (assertPaise(paise) <= 0) throw new GatewayError('Only an amount above 0 can be paid or sent back.');
  return Number(formatRupees(paise));
}

/** Their ids can be longer than a JavaScript number holds, and come with or without quotes. */
const parse = (text) => JSON.parse(text.replace(/"(cf_\w+_id)"\s*:\s*(\d+)/g, '"$1":"$2"'));

/** An id of theirs, as text. A missing one must never become the text "undefined". */
function idOf(value) {
  if (!/^[\w-]{1,64}$/.test(value ?? '')) throw new GatewayError('The gateway left out an id.');
  return String(value);
}

// A refund names only the order, and Cashfree picks the payment it goes back on. So ours say in the note which
// payment they are for; without that, our refund of one payment would look like the return of the other.
const noteFor = (gatewayPaymentId) => `No ticket for payment ${idOf(gatewayPaymentId)}`;
const paymentOf = (refund) =>
  /^No ticket for payment ([\w-]+)$/.exec(refund.refund_note ?? '')?.[1] ?? idOf(refund.cf_payment_id);

/** Ten digits, without 0 or +91 in front. A foreign number is refused, not cut to somebody else's Indian one. */
function phoneOf(mobile) {
  const digits = /^(?:0|91)?(\d{10})$/.exec(String(mobile ?? '').replace(/\D/g, ''))?.[1];
  if (!digits) throw new GatewayError('The gateway needs a mobile number of 10 digits.');
  return digits;
}

/** @param {{ timeoutMs: number, fetch?: typeof fetch }} deps */
function createCashfree({ timeoutMs, fetch: send = createFetch() }) {
  /**
   * One account, for one operation: however many calls it takes, together they get `timeoutMs`.
   * A 404 is given back by the call, because "no such order" is an answer.
   * @returns {(method: string, path: string, body?: object) => Promise<{ status: number, body: any }>}
   */
  function connect({ environment, credentials }) {
    if (!Object.hasOwn(HOSTS, environment)) throw new GatewayError('Unknown gateway environment.');
    // Checked here: inside the call a wrong key would look like a gateway that is away.
    if (![credentials?.appId, credentials?.secretKey].every((key) => /^[\x21-\x7e]+$/.test(key ?? ''))) {
      logger.error('payment gateway account has no valid keys', { environment });
      throw wrongKeys(null);
    }
    const signal = AbortSignal.timeout(timeoutMs);

    return async function call(method, path, body) {
      const startedAt = Date.now();
      // Never their text, the keys or what we sent: only words of ours, their short code, and our order id.
      const failed = (facts) =>
        logger.warn('payment gateway call failed', {
          call: `${method} ${path}`,
          environment,
          elapsedMs: Date.now() - startedAt,
          ...facts,
        });
      let res;
      let text;
      try {
        res = await send(`${HOSTS[environment]}${path}`, {
          method,
          headers: {
            'x-api-version': API_VERSION,
            'x-client-id': credentials.appId,
            'x-client-secret': credentials.secretKey,
            accept: 'application/json',
            ...(body && { 'content-type': 'application/json' }),
          },
          body: body && JSON.stringify(body),
          redirect: 'error',
          signal,
        });
        text = await res.text();
      } catch (err) {
        failed(causeOf(err));
        // Whether it arrived isn't known: whoever called asks for the state before trying again.
        throw busy('The payment gateway can’t be reached. Try again shortly.');
      }
      if (res.status === 429 || res.status >= 500) {
        failed({ category: res.status === 429 ? 'rate_limit' : 'http_5xx', gatewayStatus: res.status });
        throw busy('The payment gateway is busy. Try again shortly.');
      }
      if (res.status === 401 || res.status === 403) {
        failed({ category: 'auth', gatewayStatus: res.status });
        throw wrongKeys(res.status);
      }
      let answer = null;
      try {
        answer = parse(text);
      } catch {
        // Not JSON: refused below.
      }
      if (typeof answer !== 'object' || answer === null) {
        failed({ category: 'unreadable', gatewayStatus: res.status });
        throw new GatewayError('The gateway sent an answer we can’t read.', { status: res.status });
      }
      if (res.ok || res.status === 404 || res.status === 409) return { status: res.status, body: answer };
      const gatewayCode = /^\w{1,60}$/.test(answer.code) ? answer.code : null;
      failed({ category: 'http_4xx', gatewayStatus: res.status, gatewayCode });
      throw new GatewayError('The gateway refused the request.', { status: res.status, gatewayCode });
    };
  }

  // Lower case: SQL Server gives a UUID back in capitals, and to them that would be another order.
  const orderIdOf = (receipt) => {
    if (typeof receipt !== 'string' || !ORDER_ID.test(receipt))
      throw new GatewayError('Not a valid order id.');
    return receipt.toLowerCase();
  };
  /** An unknown order or refund. Any other 404 is a wrong address, and says nothing about the order. */
  const isMissing = ({ status, body }, code) => {
    if (status !== 404) return false;
    if (body.code !== code) throw new GatewayError('Not the gateway’s answer.', { status });
    return true;
  };
  async function listOf(call, path) {
    const { status, body } = await call('GET', path);
    if (status !== 200 || !Array.isArray(body))
      throw new GatewayError('The gateway gave no list.', { status });
    return body;
  }
  const checkoutOf = (config, order) =>
    order.order_status === 'ACTIVE' && order.payment_session_id
      ? { paymentSessionId: order.payment_session_id, mode: config.environment.toLowerCase() }
      : null;

  async function createOrder({
    tenantConfig,
    amountPaise,
    currency,
    receipt,
    customer,
    returnUrl,
    notifyUrl,
    expiresAtUtc,
  }) {
    const orderId = orderIdOf(receipt);
    const call = connect(tenantConfig);
    const name = customer.name?.trim().slice(0, 100);
    let { status, body: order } = await call('POST', '/orders', {
      order_id: orderId,
      order_amount: toRupees(amountPaise),
      order_currency: currency,
      order_expiry_time: new Date(expiresAtUtc).toISOString(),
      customer_details: {
        customer_id: String(customer.id).replace(/[^A-Za-z0-9]/g, ''),
        customer_phone: phoneOf(customer.mobile),
        ...(name?.length >= 3 && { customer_name: name }),
        ...(customer.email && { customer_email: customer.email }),
      },
      order_meta: { return_url: returnUrl, ...(notifyUrl && { notify_url: notifyUrl }) },
    });
    // Made by an earlier try whose answer got lost.
    if (status === 409) ({ status, body: order } = await call('GET', `/orders/${orderId}`));
    if (status !== 200) throw new GatewayError('The gateway made no order.', { status });
    if (
      order.order_id !== orderId ||
      order.order_currency !== currency ||
      toPaise(order.order_amount) !== amountPaise
    )
      throw new GatewayError('The gateway’s order is not the one we asked for.');
    return { gatewayOrderId: order.order_id, checkoutPayload: checkoutOf(tenantConfig, order) };
  }

  const isCaptured = (attempt) => {
    if (attempt.payment_status !== 'SUCCESS') return false;
    // Never guessed: "yes" could give a ticket for money that is only authorised, "no" would hide money we have.
    if (typeof attempt.is_captured !== 'boolean')
      throw new GatewayError('The gateway doesn’t say whether it has the money.');
    return attempt.is_captured;
  };

  /**
   * What went back of a payment, and what is on its way back. A refund on its way may still be rejected, so it is
   * never "the money is back", and never nothing either: such a payment gets no ticket.
   */
  function backOf(refunds, gatewayPaymentId) {
    const sum = (status) =>
      refunds
        .filter((r) => (REFUND_STATUS[r.refund_status] ?? 'PENDING') === status)
        .filter((r) => paymentOf(r) === gatewayPaymentId)
        .reduce((n, r) => n + toPaise(r.refund_amount), 0);
    return { refundedPaise: sum('SUCCEEDED'), refundPendingPaise: sum('PENDING') };
  }

  /** One ordinary payment, in time and of a moment ago. A time we can't read is never that. */
  function isFresh(order, taken) {
    if (order.order_status !== 'PAID' || taken.length !== 1) return false;
    const paidAt = Date.parse(taken[0].payment_completion_time);
    const age = Date.now() - paidAt;
    return paidAt <= Date.parse(order.order_expiry_time) && age >= 0 && age < REFUND_CHECK_AFTER_MS;
  }

  async function fetchOrderStatus({ tenantConfig, receipt }) {
    const orderId = orderIdOf(receipt);
    const call = connect(tenantConfig);
    const path = `/orders/${orderId}`;
    const answer = await call('GET', path);
    if (isMissing(answer, 'order_not_found'))
      return { status: 'NOT_FOUND', captures: [], checkoutPayload: null };
    const order = answer.body;
    if (order.order_id !== orderId) throw new GatewayError('The gateway answered for another order.');
    // ACTIVE means that nothing has succeeded: one call, because the next one has the smaller limit.
    if (order.order_status === 'ACTIVE')
      return {
        status: 'PENDING',
        gatewayOrderId: orderId,
        captures: [],
        checkoutPayload: checkoutOf(tenantConfig, order),
      };

    const attempts = await listOf(call, `${path}/payments`);
    const taken = attempts.filter(isCaptured);
    // Money that is only authorised is no capture, and may still become one.
    const open = attempts.some(
      (p) => !ENDED_ATTEMPTS.has(p.payment_status) || (p.payment_status === 'SUCCESS' && !isCaptured(p)),
    );
    const refunds = !taken.length || isFresh(order, taken) ? [] : await listOf(call, `${path}/refunds`);
    return {
      // PAID without a payment is an answer from between two of their steps.
      status:
        ENDED_ORDERS.has(order.order_status) && !open && !(order.order_status === 'PAID' && !taken.length)
          ? 'CLOSED'
          : 'PENDING',
      gatewayOrderId: orderId,
      captures: taken.map((p) => ({
        gatewayPaymentId: idOf(p.cf_payment_id),
        amountPaise: toPaise(p.payment_amount),
        ...backOf(refunds, idOf(p.cf_payment_id)),
        currency: toCurrency(p.payment_currency),
        method: Object.keys(p.payment_method ?? {})[0] ?? null,
        capturedAtUtc: new Date(p.payment_completion_time ?? p.payment_time),
        // Only for the log of a wrong amount: an offer of the Cashfree dashboard made it short. It excuses nothing.
        offerIds: [p.payment_offers ?? []].flat().flatMap((o) => (o?.offer_id ? [String(o.offer_id)] : [])),
      })),
      checkoutPayload: null,
    };
  }

  // Letters and digits only, 40 at most.
  const refundIdOf = (refundRef) => {
    const id = String(refundRef ?? '')
      .replace(/[^A-Za-z0-9]/g, '')
      .toLowerCase();
    if (id.length < 3 || id.length > 40) throw new GatewayError('Not a valid refund reference.');
    return id;
  };
  const refundOf = (refund) => ({
    gatewayRefundId: idOf(refund.cf_refund_id),
    // Which payment it went back on: a refund names only the order.
    gatewayPaymentId: idOf(refund.cf_payment_id),
    amountPaise: toPaise(refund.refund_amount),
    status: REFUND_STATUS[refund.refund_status] ?? 'PENDING',
  });

  async function findRefund(call, orderId, refundId) {
    const answer = await call('GET', `/orders/${orderId}/refunds/${refundId}`);
    return isMissing(answer, 'refund_not_found') ? { status: 'NOT_FOUND' } : refundOf(answer.body);
  }
  const fetchRefundStatus = async ({ tenantConfig, gatewayOrderId, refundRef }) =>
    findRefund(connect(tenantConfig), orderIdOf(gatewayOrderId), refundIdOf(refundRef));

  /**
   * Looks before it sends: Cashfree would take a refund for money that is back already out of the order's other
   * payment. The same reference is never sent twice either; they refuse it with a 400 like any refund they won't
   * make (measured), so after a refusal we look whether ours exists. Sends at most what is left of the payment.
   */
  async function createRefund({ tenantConfig, gatewayOrderId, gatewayPaymentId, amountPaise, refundRef }) {
    const orderId = orderIdOf(gatewayOrderId);
    const refundId = refundIdOf(refundRef);
    const paymentId = idOf(gatewayPaymentId);
    toRupees(amountPaise);
    const call = connect(tenantConfig);
    const path = `/orders/${orderId}`;

    const refunds = await listOf(call, `${path}/refunds`);
    const existing = refunds.find((r) => r.refund_id === refundId);
    if (existing) return refundOf(existing);
    const payment = (await listOf(call, `${path}/payments`))
      .filter(isCaptured)
      .find((p) => idOf(p.cf_payment_id) === paymentId);
    if (!payment) throw new GatewayError('The gateway has no such payment to send back.');

    const { refundedPaise, refundPendingPaise } = backOf(refunds, paymentId);
    const owed = toPaise(payment.payment_amount) - refundedPaise;
    if (owed <= 0) return { status: 'REFUNDED_OUTSIDE' };
    const sending = Math.min(amountPaise, owed);
    if (sending > owed - refundPendingPaise)
      throw busy('Another refund of this payment is still on its way. Try again later.');
    try {
      const { status, body } = await call('POST', `${path}/refunds`, {
        refund_id: refundId,
        refund_amount: toRupees(sending),
        refund_note: noteFor(paymentId),
      });
      if (status === 200) return refundOf(body);
      throw new GatewayError('The gateway made no refund.', { status });
    } catch (err) {
      if (!(err instanceof GatewayError)) throw err;
      const made = await findRefund(call, orderId, refundId);
      if (made.status !== 'NOT_FOUND') return made;
      throw err;
    }
  }

  /**
   * Signed with the account's secret key, over the time and the exact bytes received. The event is only a reason to
   * ask for the order's status, so an old one that is sent again does no harm.
   */
  function verifyWebhook({ tenantConfig, rawBody, headers }) {
    // The reason is for the log: a wrong key, a wrong route and a scanner need different repairs.
    const no = (reason) => ({ valid: false, reason });
    const signature = Buffer.from(String(headers['x-webhook-signature'] ?? ''), 'base64');
    const time = String(headers['x-webhook-timestamp'] ?? '');
    if (!Buffer.isBuffer(rawBody) || !rawBody.length) return no('NO_RAW_BODY');
    if (!time || signature.length !== 32) return no('NO_SIGNATURE');
    const { secretKey, previousSecretKey } = tenantConfig.credentials;
    const signed = [secretKey, previousSecretKey]
      .filter(Boolean)
      .some((key) =>
        timingSafeEqual(createHmac('sha256', key).update(time).update(rawBody).digest(), signature),
      );
    if (!signed) return no('SIGNATURE_MISMATCH');
    let event;
    try {
      event = parse(rawBody.toString('utf8'));
    } catch {
      return no('NOT_JSON');
    }
    const data = event?.data ?? {};
    const orderId = data.order?.order_id ?? data.refund?.order_id ?? data.auto_refund?.order_id;
    const receipt = typeof orderId === 'string' && ORDER_ID.test(orderId) ? orderId : null;
    return {
      valid: true,
      // From the content. Their own id stands in a header that isn't signed, so anybody who has one webhook could
      // send it again as a new event.
      eventId: createHash('sha256').update(rawBody).digest('hex'),
      type: String(event?.type ?? '').slice(0, 60),
      gatewayOrderId: receipt,
      receipt,
    };
  }

  return {
    // They refuse an order that ends within 15 minutes (measured; their pages name only the 5 of a setting).
    minOrderSeconds: 15 * 60,
    // An attempt begun in time may succeed this much later. It is a setting of the Cashfree account, 10 minutes at
    // least, and has to stand at 10 (docs/payments.md → Cashfree).
    settleSeconds: 10 * 60,
    createOrder,
    fetchOrderStatus,
    createRefund,
    fetchRefundStatus,
    verifyWebhook,
    /** Whether a message of this type says that money was taken. */
    reportsPayment: (type) => type === 'PAYMENT_SUCCESS_WEBHOOK',
  };
}

module.exports = { createCashfree };
