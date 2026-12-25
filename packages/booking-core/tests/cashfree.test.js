'use strict';
// The Cashfree adapter against a fake of their side (docs/payments.md → Cashfree).
const { randomUUID } = require('node:crypto');
const { logger } = require('@cbp/common/logger');
const { createGateways, GatewayError, PROVIDERS } = require('../src/payments');
const { createFakeCashfree } = require('./fakeCashfree');

const PAISE = 22360;
let bank;
let gateway;
let tenantConfig;
let receipt;
let warned;
afterEach(() => jest.restoreAllMocks());
beforeEach(() => {
  warned = jest.spyOn(logger, 'warn').mockReturnValue(logger);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
  bank = createFakeCashfree();
  gateway = createGateways({ OUTBOUND_TIMEOUT_MS: 1000 }, { fetch: bank.fetch }).of(PROVIDERS.CASHFREE);
  tenantConfig = {
    environment: 'SANDBOX',
    credentials: { appId: bank.appId, secretKey: bank.secretKey },
  };
  receipt = randomUUID();
});

const order = (extra = {}) =>
  gateway.createOrder({
    tenantConfig,
    amountPaise: PAISE,
    currency: 'INR',
    receipt,
    customer: { id: randomUUID(), name: 'Asha', mobile: '+91 98765 43210', email: null },
    returnUrl: 'https://cinema.example/payment',
    expiresAtUtc: new Date(Date.now() + 20 * 60 * 1000),
    ...extra,
  });
const status = () => gateway.fetchOrderStatus({ tenantConfig, receipt, gatewayOrderId: receipt });
const refund = (payment, extra = {}) =>
  gateway.createRefund({
    tenantConfig,
    gatewayOrderId: receipt,
    gatewayPaymentId: payment.cf_payment_id,
    amountPaise: PAISE,
    refundRef: `${receipt}-1`,
    ...extra,
  });
const away = () => {
  throw new TypeError('fetch failed');
};
const LONG_AGO = { payment_completion_time: '2026-12-01T10:00:00+05:30' };

describe('making an order', () => {
  test('the amount in rupees, the customer as they want them, and what the checkout needs', async () => {
    const made = await order();
    expect(made).toEqual({
      gatewayOrderId: receipt,
      checkoutPayload: { paymentSessionId: `session_${receipt}`, mode: 'sandbox' },
    });
    expect(bank.order(receipt).asked).toMatchObject({
      order_amount: 223.6,
      customer_details: {
        customer_id: expect.stringMatching(/^[a-z0-9]{32}$/),
        customer_phone: '9876543210',
        customer_name: 'Asha',
      },
    });
    expect(bank.order(receipt).asked.customer_details).not.toHaveProperty('customer_email');
  });

  test.each(['98765 43210', '098765-43210', '+91 (98765) 43210', '919876543210'])(
    'the mobile number %s is sent as ten digits',
    async (mobile) => {
      await order({ customer: { id: 'abc', mobile } });
      expect(bank.order(receipt).asked.customer_details.customer_phone).toBe('9876543210');
    },
  );

  test('asked again, also after a lost answer: the same order', async () => {
    bank.failNext((next) => {
      next();
      return away();
    });
    await expect(order()).rejects.toMatchObject({ code: 'SERVICE_BUSY', details: { reason: 'GATEWAY' } });
    expect((await order()).gatewayOrderId).toBe(receipt);
    expect((await order()).checkoutPayload).not.toBeNull();
  });

  test('an order of the same id with another amount is never used', async () => {
    await order();
    await expect(order({ amountPaise: PAISE + 1 })).rejects.toThrow('not the one we asked for');
    await expect(order({ currency: 'USD' })).rejects.toThrow('not the one we asked for');
  });

  test('an order that is paid already gives no checkout', async () => {
    await order();
    bank.pay(receipt);
    expect((await order()).checkoutPayload).toBeNull();
  });

  test('a mobile number that isn’t one, and an id with a path in it, are never sent', async () => {
    await expect(order({ customer: { id: 'abc', mobile: '12345' } })).rejects.toThrow('10 digits');
    await expect(order({ customer: { id: 'abc', mobile: '+44 7911 123456' } })).rejects.toThrow('10 digits');
    await expect(order({ receipt: '../refunds' })).rejects.toThrow('order id');
    await expect(order({ receipt: undefined })).rejects.toThrow('order id');
    await expect(order({ amountPaise: 0 })).rejects.toThrow('above 0');
    expect(bank.calls).toEqual([]);
  });
});

describe('the status of an order', () => {
  test('unknown, open, and open after a failed attempt', async () => {
    expect((await status()).status).toBe('NOT_FOUND');
    await order();
    bank.attempt(receipt, { payment_status: 'FAILED' });
    bank.calls.length = 0;
    expect(await status()).toMatchObject({ status: 'PENDING', captures: [], checkoutPayload: {} });
    // One call: the list of payments has the smaller limit.
    expect(bank.calls).toHaveLength(1);
  });

  test('paid: the capture in paise, with the whole id', async () => {
    await order();
    const payment = bank.pay(receipt);
    const { status: state, captures } = await status();
    expect(state).toBe('CLOSED');
    expect(captures).toEqual([
      expect.objectContaining({
        gatewayPaymentId: payment.cf_payment_id,
        amountPaise: PAISE,
        refundedPaise: 0,
        refundPendingPaise: 0,
        currency: 'INR',
        method: 'upi',
      }),
    ]);
  });

  test('every capture counts, also a second one and one that is short', async () => {
    await order();
    bank.pay(receipt, { payment_amount: 100 });
    bank.pay(receipt);
    expect((await status()).captures.map((c) => c.amountPaise)).toEqual([10000, PAISE]);
  });

  test.each(['PENDING', 'NOT_ATTEMPTED', 'A_NEW_WORD'])(
    'its time is over but an attempt is %s: still open, the money may come',
    async (payment_status) => {
      await order();
      bank.attempt(receipt, { payment_status });
      bank.setStatus(receipt, 'EXPIRED');
      expect((await status()).status).toBe('PENDING');
    },
  );

  test('its time is over and every attempt has ended: closed, without money', async () => {
    await order();
    bank.attempt(receipt, { payment_status: 'USER_DROPPED' });
    bank.setStatus(receipt, 'EXPIRED');
    expect(await status()).toEqual({
      status: 'CLOSED',
      gatewayOrderId: receipt,
      captures: [],
      checkoutPayload: null,
    });
  });

  test('money that is only authorised is no capture, and keeps the order open', async () => {
    await order();
    bank.pay(receipt, { is_captured: false });
    expect(await status()).toMatchObject({ status: 'PENDING', captures: [] });
  });

  test('what went back by hand is seen, refused refunds are not counted, a fresh payment isn’t asked', async () => {
    await order();
    const old = bank.pay(receipt, LONG_AGO);
    bank.refundByHand(receipt, old, 100);
    bank.refundByHand(receipt, old, 50, 'PENDING');
    bank.refundByHand(receipt, old, 73.6, 'REJECTED');
    // On its way isn't back: it may still be rejected.
    expect((await status()).captures[0]).toMatchObject({ refundedPaise: 10000, refundPendingPaise: 5000 });

    receipt = randomUUID();
    await order();
    bank.pay(receipt);
    await status();
    expect(bank.calls.filter((c) => c.includes(receipt) && c.endsWith('/refunds'))).toEqual([]);
  });

  test.each([
    ['paid after the order’s end', { payment_completion_time: new Date(Date.now() + 60000).toISOString() }],
    ['without a time', { payment_completion_time: null }],
  ])('a payment %s may have been sent back by Cashfree at once: asked', async (_, fields) => {
    await order();
    bank.refundByHand(receipt, bank.pay(receipt, fields), 223.6);
    expect((await status()).captures[0].refundedPaise).toBe(PAISE);
  });

  test('a second payment is asked about too, however fresh', async () => {
    await order();
    bank.pay(receipt);
    bank.refundByHand(receipt, bank.pay(receipt), 223.6);
    expect((await status()).captures.map((c) => c.refundedPaise)).toEqual([0, PAISE]);
  });

  test('amounts written as text are read too, and an offer that made a payment short is named', async () => {
    await order();
    bank.pay(receipt, { payment_amount: '203.60', payment_offers: [{ offer_id: 'offer-1' }] });
    expect((await status()).captures[0]).toMatchObject({ amountPaise: 20360, offerIds: ['offer-1'] });
  });

  test.each([
    ['half a paisa', { payment_amount: 223.605 }, 'an amount we can’t read'],
    ['a negative amount', { payment_amount: -5 }, 'an amount we can’t read'],
    ['no currency', { payment_currency: undefined }, 'a currency we can’t read'],
    ['no id', { cf_payment_id: undefined }, 'left out an id'],
    ['no word on whether it is captured', { is_captured: undefined }, 'whether it has the money'],
  ])('a payment with %s is an error, never guessed', async (_, fields, message) => {
    await order();
    bank.pay(receipt, fields);
    await expect(status()).rejects.toThrow(message);
  });

  test('a UUID in capitals, as SQL Server gives it back, is the same order', async () => {
    await order();
    receipt = receipt.toUpperCase();
    expect((await status()).status).toBe('PENDING');
    expect((await order()).gatewayOrderId).toBe(receipt.toLowerCase());
  });
});

describe('when they don’t answer as they should', () => {
  test.each([
    ['no connection', away],
    ['too many questions', () => new Response('{}', { status: 429 })],
    ['a failure of theirs', () => new Response('<html>', { status: 502 })],
  ])('%s: 503, try again; never "unknown order"', async (_, answer) => {
    await order();
    bank.failNext(answer);
    await expect(status()).rejects.toMatchObject({ status: 503, details: { reason: 'GATEWAY' } });
  });

  test('a page that isn’t theirs is an error, a 404 of a proxy too', async () => {
    bank.failNext(() => new Response('<html>', { status: 200 }));
    await expect(status()).rejects.toThrow(GatewayError);
    for (const body of ['{}', '{"code":"request_failed"}', 'null']) {
      bank.failNext(() => new Response(body, { status: 404 }));
      await expect(status()).rejects.toThrow(GatewayError);
    }
  });

  test.each([
    ['dns', () => Promise.reject(Object.assign(new TypeError('x'), { cause: { code: 'EAI_AGAIN' } }))],
    ['network', () => Promise.reject(Object.assign(new TypeError('x'), { cause: { code: 'ECONNRESET' } }))],
    ['rate_limit', () => new Response('{}', { status: 429 })],
    ['http_5xx', () => new Response('{}', { status: 503 })],
    ['unreadable', () => new Response('<html>', { status: 200 })],
    ['http_4xx', () => new Response('{"code":"order_expired"}', { status: 400 })],
  ])('the log says why: %s', async (category, answer) => {
    bank.failNext(answer);
    await expect(status()).rejects.toThrow();
    expect(warned).toHaveBeenCalledWith(
      'payment gateway call failed',
      expect.objectContaining({ category, call: `GET /orders/${receipt}`, elapsedMs: expect.any(Number) }),
    );
  });

  test.each([
    ['refused', { appId: 'app', secretKey: 'top-secret' }, 401],
    ['missing', undefined, null],
    ['half there', { appId: 'app' }, null],
    ['no text for a header', { appId: 'app', secretKey: 'line\nbreak' }, null],
  ])(
    'keys that are %s: 503 for the customer, the cause for us, the key for nobody',
    async (_, keys, gatewayStatus) => {
      tenantConfig.credentials = keys;
      const err = await status().catch((e) => e);
      expect(err).toMatchObject({ status: 503, details: { reason: 'GATEWAY' }, cause: { gatewayStatus } });
      expect(err.cause).toBeInstanceOf(GatewayError);
      const seen = JSON.stringify([{ ...err }, err.stack, err.cause.stack, warned.mock.calls]);
      expect(seen).not.toContain('top-secret');
    },
  );

  test('the time limit is for the whole operation, not for each call', async () => {
    await order();
    bank.pay(receipt);
    gateway = createGateways({ OUTBOUND_TIMEOUT_MS: 30 }, { fetch: bank.fetch }).of(PROVIDERS.CASHFREE);
    bank.failNext(async (next) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return next();
    });
    await expect(status()).rejects.toMatchObject({ status: 503 });
    expect(warned.mock.calls[0][1].category).toBe('timeout');
  });

  test('an unknown provider or environment calls nobody', async () => {
    expect(() => createGateways({ OUTBOUND_TIMEOUT_MS: 1 }).of('constructor')).toThrow('Unknown payment');
    tenantConfig.environment = 'PRODUCTION';
    await expect(status()).rejects.toMatchObject({ status: 503 }); // the fake is only their sandbox
    tenantConfig.environment = 'https://evil.example';
    await expect(status()).rejects.toThrow('Unknown gateway environment');
    expect(bank.calls).toEqual([]);
  });
});

describe('refunds', () => {
  test('sent once, however often and from however many processes it is asked', async () => {
    await order();
    const payment = bank.pay(receipt);
    const both = await Promise.all([refund(payment), refund(payment)]);
    const later = await refund(payment);
    expect(new Set([...both, later].map((r) => r.gatewayRefundId)).size).toBe(1);
    expect(later).toMatchObject({
      status: 'PENDING',
      amountPaise: PAISE,
      gatewayPaymentId: payment.cf_payment_id,
    });
    expect(bank.order(receipt).refunds).toHaveLength(1);
  });

  test('its answer got lost: asked again it is the same refund', async () => {
    await order();
    const payment = bank.pay(receipt);
    bank.failNext((next) => next());
    bank.failNext((next) => next());
    bank.failNext((next) => {
      next();
      return away();
    });
    await expect(refund(payment)).rejects.toMatchObject({ status: 503 });
    expect((await refund(payment)).status).toBe('PENDING');
    expect(bank.order(receipt).refunds).toHaveLength(1);
  });

  test('the money went back by hand meanwhile: said so, and nothing is sent', async () => {
    await order();
    const payment = bank.pay(receipt);
    bank.refundByHand(receipt, payment, 223.6);
    expect(await refund(payment)).toEqual({ status: 'REFUNDED_OUTSIDE' });
    expect(bank.order(receipt).refunds).toHaveLength(1);
  });

  test('part of it went back by hand: the rest is owed, also after a refusal', async () => {
    await order();
    const payment = bank.pay(receipt);
    bank.refundByHand(receipt, payment, 150);
    const refused = () => new Response('{"code":"balance_too_low"}', { status: 400 });
    for (const step of [(next) => next(), (next) => next(), refused]) bank.failNext(step);
    await expect(refund(payment, { amountPaise: 7360 })).rejects.toMatchObject({
      gatewayCode: 'balance_too_low',
    });
    expect((await refund(payment)).amountPaise).toBe(7360);
  });

  test('a refund by hand is still on its way: wait, because it may be rejected', async () => {
    await order();
    const payment = bank.pay(receipt);
    const byHand = bank.refundByHand(receipt, payment, 223.6, 'PENDING_APPROVAL');
    await expect(refund(payment)).rejects.toMatchObject({ status: 503, details: { reason: 'GATEWAY' } });
    byHand.status = 'REJECTED';
    expect((await refund(payment)).amountPaise).toBe(PAISE);
  });

  test('paid twice, and Cashfree sent the second back itself: the first is not touched', async () => {
    await order();
    bank.pay(receipt);
    const second = bank.pay(receipt);
    bank.refundByHand(receipt, second, 223.6);
    expect(await refund(second)).toEqual({ status: 'REFUNDED_OUTSIDE' });
    expect(bank.order(receipt).refunds).toHaveLength(1);
  });

  test('both payments are owed, and Cashfree takes our first refund from the other one: both go back', async () => {
    await order();
    const [first, second] = [bank.pay(receipt), bank.pay(receipt)];
    bank.order(receipt).refundsGoTo = second;
    await refund(first);
    bank.order(receipt).refunds[0].status = 'SUCCESS';
    expect((await status()).captures.map((c) => c.refundedPaise)).toEqual([PAISE, 0]);
    expect((await refund(second, { refundRef: `${receipt}-2` })).amountPaise).toBe(PAISE);
    expect(bank.order(receipt).refunds).toHaveLength(2);
  });

  test('of nothing, or of a payment they don’t know: never sent', async () => {
    await order();
    const payment = bank.pay(receipt);
    await expect(refund(payment, { amountPaise: 0 })).rejects.toThrow('above 0');
    await expect(refund(payment, { refundRef: undefined })).rejects.toThrow('refund reference');
    await expect(refund({ cf_payment_id: '1' })).rejects.toThrow('no such payment');
    expect(bank.order(receipt).refunds).toEqual([]);
  });

  test.each([
    ['SUCCESS', 'SUCCEEDED'],
    ['ONHOLD', 'PENDING'],
    ['CANCELLED', 'FAILED'],
    ['A_NEW_WORD', 'PENDING'],
  ])('their %s is our %s', async (theirs, ours) => {
    await order();
    await refund(bank.pay(receipt));
    bank.order(receipt).refunds[0].status = theirs;
    const ask = { tenantConfig, gatewayOrderId: receipt, refundRef: `${receipt}-1` };
    expect((await gateway.fetchRefundStatus(ask)).status).toBe(ours);
    expect((await gateway.fetchRefundStatus({ ...ask, refundRef: `${receipt}-2` })).status).toBe('NOT_FOUND');
  });
});

describe('webhooks', () => {
  const event = () => ({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: receipt } } });
  const verify = (hook, config = tenantConfig) => gateway.verifyWebhook({ tenantConfig: config, ...hook });

  test('signed with the account’s key: which order, and the same id when it is repeated', () => {
    const first = verify(bank.webhook(event()));
    expect(first).toMatchObject({ valid: true, receipt, type: 'PAYMENT_SUCCESS_WEBHOOK' });
    expect(verify(bank.webhook(event(), { time: '1' })).eventId).toBe(first.eventId);
    const hook = bank.webhook(event());
    // That header isn't signed: it can't make an old event new.
    hook.headers['x-idempotency-key'] = 'another-id';
    expect(verify(hook).eventId).toBe(first.eventId);
  });

  test('refund events name their order too, others name none', () => {
    const of = (data) => verify(bank.webhook({ type: 'X', data })).receipt;
    expect(of({ refund: { order_id: receipt } })).toBe(receipt);
    expect(of({ auto_refund: { order_id: receipt } })).toBe(receipt);
    expect(of(undefined)).toBeNull();
    expect(of({ order: { order_id: { a: 1 } } })).toBeNull();
  });

  test('the key before a change is still accepted, another one is not', () => {
    const hook = bank.webhook(event());
    const changed = { ...tenantConfig, credentials: { appId: 'app', secretKey: 'new' } };
    expect(verify(hook, changed)).toEqual({ valid: false, reason: 'SIGNATURE_MISMATCH' });
    changed.credentials.previousSecretKey = bank.secretKey;
    expect(verify(hook, changed).valid).toBe(true);
  });

  test('a changed body or time, no signature, a parsed body, or text that isn’t JSON: refused, and why', () => {
    const hook = bank.webhook(event());
    const wrong = [
      [{ ...hook, rawBody: Buffer.concat([hook.rawBody, Buffer.from(' ')]) }, 'SIGNATURE_MISMATCH'],
      [{ ...hook, headers: { ...hook.headers, 'x-webhook-timestamp': '1' } }, 'SIGNATURE_MISMATCH'],
      [{ ...hook, headers: { ...hook.headers, 'x-webhook-signature': 'abc' } }, 'NO_SIGNATURE'],
      [{ ...hook, headers: {} }, 'NO_SIGNATURE'],
      [{ ...hook, rawBody: event() }, 'NO_RAW_BODY'],
      [bank.webhook('not json', { raw: true }), 'NOT_JSON'],
    ];
    for (const [h, reason] of wrong) expect(verify(h)).toEqual({ valid: false, reason });
  });
});
