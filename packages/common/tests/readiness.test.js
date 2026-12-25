'use strict';
// F12: /health/ready says whether the database answers, and can't be used to take its connections.
const request = require('supertest');
const { buildApp } = require('../src/http/buildApp');
const { createReadiness } = require('../src/http/readiness');

const env = { NODE_ENV: 'test', TRUST_PROXY: false, IDEMPOTENCY_STALE_SECONDS: 120 };
const app = (isReady) => buildApp({ env, mount: () => {}, isReady });

test('200 when the database answers; 503 with the standard body and no detail when it does not', async () => {
  const up = await request(app(createReadiness({ ping: async () => [{ ok: 1 }] }))).get('/health/ready');
  expect([up.status, up.body]).toEqual([200, { status: 'ok' }]);
  const ping = async () => {
    throw new Error('connect sql01:1433');
  };
  const down = await request(app(createReadiness({ ping }))).get('/health/ready');
  expect(down.status).toBe(503);
  expect(down.body).toEqual({
    error: { code: 'SERVICE_BUSY', message: 'The service is not ready.', requestId: expect.any(String) },
  });
  expect((await request(app(createReadiness({ ping }))).get('/health')).status).toBe(200);
});

test('without a database (not set up) it is 503, not an error', async () => {
  expect((await request(app()).get('/health/ready')).status).toBe(503);
});

test('one query however many ask; the answer is kept for a moment, then asked again', async () => {
  let clock = 0;
  const ping = jest.fn(async () => {});
  const isReady = createReadiness({ ping, cacheMs: 2000, now: () => clock });
  expect(await Promise.all(Array.from({ length: 50 }, isReady))).toEqual(Array(50).fill(true));
  clock = 1999;
  await isReady();
  expect(ping).toHaveBeenCalledTimes(1);
  clock = 2000;
  await isReady();
  expect(ping).toHaveBeenCalledTimes(2);
});

test('a database that stays silent is not ready in time, and gets no second query meanwhile', async () => {
  let answer;
  const ping = jest.fn(() => new Promise((r) => (answer = r)));
  const isReady = createReadiness({ ping, timeoutMs: 5, cacheMs: 0 });
  expect(await isReady()).toBe(false);
  expect(await isReady()).toBe(false);
  expect(ping).toHaveBeenCalledTimes(1);
  answer();
  await new Promise(setImmediate);
  ping.mockResolvedValue();
  expect(await isReady()).toBe(true);
  expect(ping).toHaveBeenCalledTimes(2);
});
