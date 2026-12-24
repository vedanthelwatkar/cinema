'use strict';
// The limits of the public booking routes (docs/tenancy-and-security.md → Rate limiting).
const express = require('express');
const request = require('supertest');
const { guestSessionLimiter, holdLimiter, browseLimiter, addressKey } = require('../src/rateLimiters');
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
