'use strict';
// npm run dev:cashfree-check: our gateway code against the real Cashfree sandbox. Makes one small order with made-up
// customer data, pays it with Cashfree's own test UPI id, sends it back and prints what came of each step.
// Development only: it refuses the production account, and never prints a key.
const { randomUUID } = require('node:crypto');
const { createGateways, PROVIDERS } = require('../packages/booking-core/src/payments');

const { CASHFREE_ENV, CASHFREE_APP_ID, CASHFREE_SECRET_KEY } = process.env;
const SANDBOX = 'https://sandbox.cashfree.com/pg';
const say = (step, answer) => console.log(`${step}:`, JSON.stringify(answer));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the customer's browser does on the checkout page; our services never call this. */
async function asCustomer(path, body) {
  const res = await fetch(`${SANDBOX}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-version': '2026-01-01',
      'x-client-id': CASHFREE_APP_ID,
      'x-client-secret': CASHFREE_SECRET_KEY,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text.replace(/"(cf_\w+_id)"\s*:\s*(\d+)/g, '"$1":"$2"')) };
}

async function main() {
  if (!/^(sandbox|test)$/i.test(CASHFREE_ENV ?? '') || !CASHFREE_APP_ID || !CASHFREE_SECRET_KEY)
    throw new Error(
      'Set CASHFREE_ENV=sandbox, CASHFREE_APP_ID and CASHFREE_SECRET_KEY in services/booking/.env first.',
    );
  const gateway = createGateways({ OUTBOUND_TIMEOUT_MS: 15000 }).of(PROVIDERS.CASHFREE);
  const tenantConfig = {
    environment: 'SANDBOX',
    credentials: { appId: CASHFREE_APP_ID, secretKey: CASHFREE_SECRET_KEY },
  };
  const receipt = randomUUID();
  const status = () => gateway.fetchOrderStatus({ tenantConfig, receipt, gatewayOrderId: receipt });

  say('an unknown order', (await status()).status);
  const ask = {
    tenantConfig,
    amountPaise: 22360,
    currency: 'INR',
    receipt,
    customer: { id: randomUUID(), name: 'Test Customer', mobile: '9999999999', email: 'test@example.com' },
    returnUrl: 'https://example.com/payment',
    expiresAtUtc: new Date(Date.now() + (gateway.minOrderSeconds + 60) * 1000),
  };
  const order = await gateway.createOrder(ask);
  say('order made, with a checkout', Boolean(order.checkoutPayload?.paymentSessionId));
  const again = await gateway.createOrder(ask);
  say('asked again, the same order', again.gatewayOrderId === order.gatewayOrderId);
  say('before paying', (await status()).status);

  const pay = await asCustomer('/orders/sessions', {
    payment_session_id: order.checkoutPayload.paymentSessionId,
    payment_method: { upi: { channel: 'collect', upi_id: 'testsuccess@gocash' } },
  });
  say('paid with the test UPI id', { status: pay.status, code: pay.body.code });
  let now = await status();
  for (let i = 0; i < 25 && !now.captures.length; i += 1) {
    await wait(3000);
    now = await status();
  }
  say('after paying', now);
  if (!now.captures.length) throw new Error('The test payment did not arrive.');

  const refund = {
    tenantConfig,
    gatewayOrderId: receipt,
    amountPaise: 22360,
    refundRef: `${randomUUID()}-1`,
  };
  const [{ gatewayPaymentId }] = now.captures;
  say('refund', await gateway.createRefund({ ...refund, gatewayPaymentId }));
  say('the same refund again', await gateway.createRefund({ ...refund, gatewayPaymentId }));
  say('refund status', await gateway.fetchRefundStatus(refund));
}

main().catch((err) => {
  console.error(`${err.name}: ${err.message}`, err.gatewayStatus ?? '', err.gatewayCode ?? '');
  process.exitCode = 1;
});
