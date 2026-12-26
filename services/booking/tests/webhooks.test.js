'use strict';
// The webhook route without a database: the exact bytes reach the check, the answer comes before the work, and no
// company's refused messages stop another's.
const { randomUUID } = require('node:crypto');
const net = require('node:net');
const request = require('supertest');
const { logger } = require('@cbp/common/logger');
const { createApp } = require('../src/app');
const { env, tokens } = require('./helpers');

const id = randomUUID();
const accept = (work = null, tenantId = 1) => ({ tenantId, work });
let engine;
let app;
const make = (webhooks) => createApp(env, { tokens, booking: engine, limits: { webhooks } });
const send = (body = '{}', { to = app, account = id, type = 'application/json' } = {}) =>
  request(to).post(`/api/booking/webhooks/cashfree/${account}`).set('Content-Type', type).send(body);

beforeEach(() => {
  jest.spyOn(logger, 'warn').mockReturnValue(logger);
  engine = { receiveWebhook: jest.fn(async () => accept()) };
  app = make();
});
afterEach(() => jest.restoreAllMocks());

test('the body arrives byte for byte, whatever type it says it is, without a host, a session or a key', async () => {
  const body = '{ "a": 1.0,\n "b":"é" }';
  for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
    const res = await send(body, { type });
    expect([res.status, res.body]).toEqual([200, { received: true }]);
    const message = engine.receiveWebhook.mock.lastCall[0];
    expect(message).toMatchObject({ provider: 'CASHFREE', accountId: id });
    expect(message.rawBody.equals(Buffer.from(body))).toBe(true);
  }
});

test('refused: 401 with one answer for every reason; too large 413; the database down 5xx, so that they send it again', async () => {
  engine.receiveWebhook.mockResolvedValueOnce(null);
  const res = await send();
  expect([res.status, res.body.error.code]).toEqual([401, 'UNAUTHENTICATED']);
  expect((await send('x'.repeat(257 * 1024))).status).toBe(413);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
  engine.receiveWebhook.mockRejectedValueOnce(new Error('down'));
  expect((await send()).status).toBeGreaterThanOrEqual(500);
});

test('answered before the work is done; stopping waits for it; a failure is left to the job', async () => {
  let finish;
  engine.receiveWebhook.mockResolvedValueOnce(accept(() => new Promise((_, reject) => (finish = reject))));
  expect((await send()).status).toBe(200);
  let stopped = false;
  const idle = app.locals.webhooks.idle().then(() => (stopped = true));
  await new Promise(setImmediate);
  expect(stopped).toBe(false);
  finish(new Error('gateway down'));
  await idle;
  expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/the job tries again/), expect.anything());
});

test('at most 4 of one company and 10 in all are worked on at once; the others are answered and wait for the job', async () => {
  const finishers = [];
  const work = jest.fn(() => new Promise((resolve) => finishers.push(resolve)));
  for (const tenantId of [1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3]) {
    engine.receiveWebhook.mockResolvedValueOnce(accept(work, tenantId));
    expect((await send()).status).toBe(200);
  }
  expect(work).toHaveBeenCalledTimes(10);
  finishers.forEach((f) => f());
  await app.locals.webhooks.idle();
  engine.receiveWebhook.mockResolvedValueOnce(accept(async () => work.mockName('again')));
  expect((await send()).status).toBe(200);
});

test('refused messages are limited per account, so one wrong key doesn’t stop the others; good ones only as a flood', async () => {
  app = make({ refusals: { limit: 2 } });
  for (let i = 0; i < 4; i += 1) expect((await send()).status).toBe(200);
  engine.receiveWebhook.mockImplementation(async ({ accountId }) => (accountId === id ? null : accept()));
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await send()).status);
  expect(statuses).toEqual([401, 401, 429]);
  expect((await send('{}', { account: randomUUID() })).status).toBe(200);
  const flooded = make({ flood: { limit: 1 } });
  await send('{}', { to: flooded });
  expect((await send('{}', { to: flooded })).status).toBe(429);
});

test('senders whose bodies never come: customers are still answered, and they are hung up on', async () => {
  const to = make({ receiving: 2, bodyMs: 300 });
  const server = to.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const stalled = [1, 2].map(() => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(
      `POST /api/booking/webhooks/cashfree/${randomUUID()} HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\n`,
    );
    return new Promise((resolve) => socket.once('close', resolve));
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await send('{}', { to: server })).status).toBe(503);
    expect((await request(server).get('/health')).status).toBe(200);
    expect((await request(server).get('/api/booking/nothing')).status).toBe(404);
    await Promise.all(stalled);
    expect((await send('{}', { to: server })).status).toBe(200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('one address can’t take every place for receiving messages', async () => {
  const to = make({ receiving: 2, receivingPerAddress: 1, bodyMs: 300 });
  const server = to.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const socket = net.connect(server.address().port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(
    `POST /api/booking/webhooks/cashfree/${id} HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\n`,
  );
  const closed = new Promise((resolve) => socket.once('close', resolve));
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await send('{}', { to: server })).status).toBe(503);
    expect((await send('{}', { to: server }).set('X-Forwarded-For', '203.0.113.7')).status).toBe(200);
    await closed;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a broken address is limited like any other', async () => {
  const to = make({ flood: { limit: 1 } });
  const statuses = [];
  for (let i = 0; i < 2; i += 1)
    statuses.push((await request(to).post('/api/booking/webhooks/cashfree/%ff')).status);
  expect(statuses).toEqual([400, 429]);
});
