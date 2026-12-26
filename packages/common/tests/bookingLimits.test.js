'use strict';
// The limits of the public booking routes (docs/tenancy-and-security.md → Rate limiting).
const express = require('express');
const request = require('supertest');
const {
  guestSessionLimiter,
  holdLimiter,
  voucherLimiters,
  browseLimiter,
  webhookFloodLimiter,
  webhookRefusalLimiter,
  webhookGuessLimiter,
  addressKey,
} = require('../src/rateLimiters');
const { errorHandler } = require('../src/errorHandler');

const appWith = (limiter) => {
  const app = express();
  app.use((req, res, next) => {
    const guest = Number(req.get('x-guest'));
    if (guest) req.ctx = { principalType: 'guest', guestSessionId: guest };
    next();
  });
  app.use(limiter, (req, res) => res.json({ key: addressKey(req) }));
  app.use(errorHandler());
  return app;
};
const statuses = async (app, guests) => {
  const out = [];
  for (const g of guests) out.push((await request(app).get('/').set('x-guest', String(g))).status);
  return out;
};

test('holds are counted per guest, sessions and show lists per address', async () => {
  expect(await statuses(appWith(holdLimiter({ limit: 1 })), [1, 2, 1])).toEqual([200, 200, 429]);
  for (const make of [guestSessionLimiter, browseLimiter])
    expect(await statuses(appWith(make({ limit: 2 })), [1, 2, 3])).toEqual([200, 200, 429]);
});

test('voucher codes: only refused ones count, per guest and per address', async () => {
  const app = express();
  app.use((req, res, next) => {
    req.ctx = { principalType: 'guest', guestSessionId: Number(req.get('x-guest')) };
    next();
  });
  app.use(...voucherLimiters({ buyer: { limit: 2 }, address: { limit: 3 } }), (req, res) =>
    res.status(Number(req.get('x-answer'))).json({}),
  );
  app.use(errorHandler());
  const tries = async (guest, ...answers) => {
    const out = [];
    for (const a of answers)
      out.push((await request(app).get('/').set('x-guest', String(guest)).set('x-answer', String(a))).status);
    return out;
  };
  // Good codes, a hold that ended and a busy server cost nothing.
  expect(await tries(1, 200, 409, 503, 200, 422, 422, 200)).toEqual([200, 409, 503, 200, 422, 422, 429]);
  // Another visitor of the same address has the address's third try, and no more.
  expect(await tries(2, 422, 422)).toEqual([422, 429]);
});

test('without options the documented limits apply', async () => {
  for (const [make, limit] of [
    [holdLimiter, 20],
    [guestSessionLimiter, 300],
    [browseLimiter, 300],
  ]) {
    const res = await request(appWith(make())).get('/').set('x-guest', '1');
    expect(res.headers['ratelimit-policy']).toContain(`q=${limit}`);
  }
});

test('gateway messages: refused ones per account, nothing else counts; all of them only as a flood', async () => {
  const app = express();
  app.post('/:accountId', webhookRefusalLimiter({ limit: 2 }), (req, res) =>
    res.status(Number(req.get('x-answer'))).json({}),
  );
  app.use(errorHandler());
  const send = async (account, answer) =>
    (await request(app).post(`/${account}`).set('x-answer', String(answer))).status;
  const out = [];
  const [a, b] = ['a', 'b'].map((c) => `${c.repeat(8)}-1111-4111-8111-111111111111`);
  for (const [account, answer] of [
    [a, 200],
    [a, 503],
    [a, 401],
    [a.toUpperCase(), 401],
    [a, 200],
    [b, 200],
  ])
    out.push(await send(account, answer));
  expect(out).toEqual([200, 503, 401, 401, 429, 200]);
  // Invented texts share one limit.
  const invented = [];
  for (const text of ['x', 'y', 'z']) invented.push(await send(text, 401));
  expect(invented).toEqual([401, 401, 429]);
  expect(await statuses(appWith(webhookFloodLimiter({ limit: 1 })), [1, 2])).toEqual([200, 429]);
});

test('refused gateway messages have a limit per address too, whatever account they name', async () => {
  const app = express();
  app.post('/:accountId', webhookGuessLimiter({ limit: 2 }), (req, res) =>
    res.status(Number(req.get('x-answer'))).json({}),
  );
  app.use(errorHandler());
  const out = [];
  for (const [account, answer] of [
    ['a', 200],
    ['b', 401],
    ['c', 401],
    ['d', 200],
  ])
    out.push((await request(app).post(`/${account}`).set('x-answer', String(answer))).status);
  expect(out).toEqual([200, 401, 401, 429]);
});
