'use strict';
// Cashfree's side, in memory, for tests without the internet: it answers our real adapter the way their sandbox was
// seen to answer (npm run dev:cashfree-check). `pay`, `attempt` and `refundByHand` are what customers and staff do.
const { createHmac, randomInt } = require('node:crypto');

const json = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const refuse = (status, code) => json(status, { message: code, code, type: 'invalid_request_error' });
// Longer than a JavaScript number holds, as theirs are.
const newId = () => `14899643974${String(randomInt(1e8)).padStart(8, '0')}`;

function createFakeCashfree({ appId = 'app', secretKey = 'secret' } = {}) {
  const orders = new Map();
  const calls = [];
  const failures = [];

  const orderBody = (o) => ({
    order_id: o.id,
    order_amount: o.amount,
    order_currency: o.currency,
    order_status: o.status,
    order_expiry_time: o.asked.order_expiry_time,
    payment_session_id: `session_${o.id}`,
  });
  const refundBody = (r) => ({
    cf_refund_id: r.cfId,
    cf_payment_id: r.paymentId,
    refund_id: r.id,
    refund_amount: r.amount,
    refund_status: r.status,
    refund_note: r.note,
  });

  function answer(method, path, body) {
    const [, , id, what, refundId] = path.split('/');
    if (method === 'POST' && !id) {
      if (orders.has(body.order_id)) return refuse(409, 'order_already_exists');
      if (Date.parse(body.order_expiry_time) < Date.now() + 15 * 60 * 1000)
        return refuse(400, 'order_expiry_time_invalid');
      const order = {
        id: body.order_id,
        amount: body.order_amount,
        currency: body.order_currency,
        status: 'ACTIVE',
        payments: [],
        refunds: [],
        asked: body,
      };
      orders.set(order.id, order);
      return json(200, orderBody(order));
    }
    const order = orders.get(id);
    if (!order) return refuse(404, 'order_not_found');
    if (!what) return json(200, orderBody(order));
    if (what === 'payments')
      // Their webhooks and some answers send ids without quotes.
      return json(
        200,
        JSON.stringify(order.payments).replace(/"cf_payment_id":"(\d+)"/g, '"cf_payment_id":$1'),
      );
    if (method === 'GET' && !refundId) return json(200, order.refunds.map(refundBody));
    const known = order.refunds.find((r) => r.id === (refundId ?? body.refund_id));
    if (method === 'GET') return known ? json(200, refundBody(known)) : refuse(404, 'refund_not_found');
    if (known) return refuse(400, 'request_invalid');
    const paid = order.payments.filter((p) => p.payment_status === 'SUCCESS');
    if (!paid.length) return refuse(400, 'order_id_not_paid');
    const left =
      paid.reduce((n, p) => n + p.payment_amount, 0) -
      order.refunds.filter((r) => r.status !== 'REJECTED').reduce((n, r) => n + r.amount, 0);
    if (body.refund_amount > left) return refuse(400, 'refund_post_failed');
    // It is theirs to say which payment it goes back on.
    const from = order.refundsGoTo ?? paid[0];
    const made = refund(order, from, body.refund_id, body.refund_amount, 'PENDING');
    made.note = body.refund_note;
    return json(200, refundBody(made));
  }

  function refund(order, payment, id, amount, status) {
    const made = { id, amount, status, cfId: newId(), paymentId: payment.cf_payment_id };
    order.refunds.push(made);
    return made;
  }

  /** One attempt of the customer; `fields` as Cashfree names them. */
  function attempt(id, fields) {
    const order = orders.get(id);
    const payment = {
      cf_payment_id: newId(),
      payment_status: 'PENDING',
      is_captured: false,
      payment_amount: order.amount,
      payment_currency: order.currency,
      payment_completion_time: null,
      payment_time: new Date().toISOString(),
      payment_method: { upi: { channel: 'collect' } },
      ...fields,
    };
    order.payments.push(payment);
    return payment;
  }

  return {
    appId,
    secretKey,
    calls,
    order: (id) => orders.get(id),
    attempt,
    /** The customer pays: PAID, with one more captured payment. */
    pay(id, fields = {}) {
      orders.get(id).status = 'PAID';
      return attempt(id, {
        payment_status: 'SUCCESS',
        is_captured: true,
        payment_completion_time: new Date().toISOString(),
        ...fields,
      });
    },
    setStatus: (id, status) => (orders.get(id).status = status),
    refundByHand: (id, payment, amount, status = 'SUCCESS') =>
      refund(orders.get(id), payment, `hand${newId()}`, amount, status),
    /** The next call isn't answered normally: `run(next)` may answer, throw, or call next() first. */
    failNext: (run) => failures.push(run),
    /** A webhook as they sign it. */
    webhook(body, { key = secretKey, time = String(Date.now()), raw = false } = {}) {
      const rawBody = Buffer.from(raw ? body : JSON.stringify(body));
      const signature = createHmac('sha256', key).update(time).update(rawBody).digest('base64');
      return { rawBody, headers: { 'x-webhook-signature': signature, 'x-webhook-timestamp': time } };
    },
    async fetch(url, { method, headers, body, signal }) {
      signal.throwIfAborted();
      const { host, pathname } = new URL(url);
      if (host !== 'sandbox.cashfree.com') throw new TypeError('fetch failed');
      const path = pathname.replace(/^\/pg/, '');
      calls.push(`${method} ${path}`);
      const next = () =>
        headers['x-client-id'] === appId && headers['x-client-secret'] === secretKey
          ? answer(method, path, body && JSON.parse(body))
          : json(401, { code: 'request_failed', message: `wrong ${headers['x-client-secret']}` });
      const failure = failures.shift();
      return failure ? failure(next) : next();
    },
  };
}

module.exports = { createFakeCashfree };
