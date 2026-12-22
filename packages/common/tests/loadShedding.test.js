'use strict';
// A5.2/A45: overload is shed with a retryable 503 before any work, and a request past its
// deadline (or whose client left) starts no new transaction.
const { EventEmitter } = require('node:events');
const express = require('express');
const request = require('supertest');
const { checkRequestSignal, withoutRequestSignal } = require('@cbp/db');
const { concurrencyGate, requestDeadline } = require('../src/http/loadShedding');
const { errorHandler } = require('../src/errorHandler');

const quiet = { error() {}, info() {} };

describe('concurrencyGate', () => {
  test('past maxInFlight → 503 SERVICE_BUSY + Retry-After; slots free up when responses close', async () => {
    let release;
    const held = new Promise((r) => (release = r));
    const gate = concurrencyGate({ maxInFlight: 1 });
    const app = express();
    app.use(gate);
    app.get('/slow', async (req, res) => {
      await held;
      res.sendStatus(204);
    });
    app.get('/fast', (req, res) => res.sendStatus(204));
    app.use(errorHandler({ log: quiet }));

    const slow = request(app)
      .get('/slow')
      .then((r) => r);
    while (gate.inFlight() === 0) await new Promise((r) => setImmediate(r));
    const busy = await request(app).get('/fast');
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.body.error).toMatchObject({ code: 'SERVICE_BUSY', details: { reason: 'IN_FLIGHT' } });
    release();
    expect((await slow).status).toBe(204);
    expect(gate.inFlight()).toBe(0);
    expect((await request(app).get('/fast')).status).toBe(204);
  });
});

describe('concurrencyGate per IP (D87)', () => {
  test('one address holds at most maxPerIp slots; others still get in; its slots come back', () => {
    const gate = concurrencyGate({ maxInFlight: 3, maxPerIp: 2 });
    const open = (ip) => {
      const res = new EventEmitter();
      let err = 'not called';
      gate({ ip }, res, (e) => (err = e));
      return { res, err };
    };
    const a1 = open('1.1.1.1');
    const a2 = open('1.1.1.1');
    expect([a1.err, a2.err]).toEqual([undefined, undefined]);
    expect(open('1.1.1.1').err).toMatchObject({ status: 503, details: { reason: 'IN_FLIGHT' } });
    expect(open('2.2.2.2').err).toBeUndefined();
    expect(open('3.3.3.3').err).toMatchObject({ status: 503 }); // the process limit
    a1.res.emit('close');
    expect(open('1.1.1.1').err).toBeUndefined();
    expect(gate.inFlight()).toBe(3);
  });
});

describe('requestDeadline', () => {
  test('before the deadline work starts; after it the next transaction is refused with 503 DEADLINE', async () => {
    let clock = 1000;
    const app = express();
    app.use(requestDeadline({ timeoutMs: 50, now: () => clock }));
    app.get('/', (req, res) => {
      checkRequestSignal(); // what every outermost transaction does first
      clock += 100;
      try {
        checkRequestSignal();
      } catch (err) {
        // bookkeeping (e.g. releasing an idempotency key) still runs without the signal
        withoutRequestSignal(() => checkRequestSignal());
        throw err;
      }
      res.sendStatus(204);
    });
    app.use(errorHandler({ log: quiet }));
    const res = await request(app).get('/');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.error.details).toEqual({ reason: 'DEADLINE' });
  });

  test('a client that has gone gets no new work (CLIENT_CLOSED, logged only)', async () => {
    const app = express();
    const seen = [];
    app.use(requestDeadline({ timeoutMs: 10000 }));
    app.get('/', (req, res, next) => {
      req.socket.destroy();
      try {
        checkRequestSignal();
      } catch (err) {
        seen.push(err.code);
      }
      next();
    });
    await request(app)
      .get('/')
      .catch(() => {});
    expect(seen).toEqual(['CLIENT_CLOSED']);
  });

  test('outside a request there is no signal and nothing is refused', () => {
    expect(() => checkRequestSignal()).not.toThrow();
  });
});

describe('errorHandler: pool exhaustion (A5.2)', () => {
  test('a Sequelize acquire timeout is a retryable 503, not a 500', async () => {
    const app = express();
    app.get('/', () => {
      const err = new Error('Operation timeout');
      err.name = 'SequelizeConnectionAcquireTimeoutError';
      throw err;
    });
    app.use(errorHandler({ log: quiet }));
    const res = await request(app).get('/');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.error).toMatchObject({ code: 'SERVICE_BUSY', details: { reason: 'DB_POOL' } });
  });
});
