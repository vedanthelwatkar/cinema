'use strict';
const express = require('express');
const request = require('supertest');
const Joi = require('joi');
const { errorHandler, notFoundHandler } = require('../src/errorHandler');
const { NotFoundError, ConflictError, CODES } = require('../src/errors');
const { requestId } = require('../src/requestId');

const silent = { info: jest.fn(), error: jest.fn() };

function appThrowing(err) {
  const app = express();
  app.use(requestId());
  app.use(express.json());
  app.post('/x', () => {
    throw err;
  });
  app.get('/x', () => {
    throw err;
  });
  app.use(notFoundHandler());
  app.use(errorHandler({ log: silent }));
  return app;
}

describe('client mistakes and deadlocks (D87)', () => {
  test.each([
    ['request.aborted', 400, 'VALIDATION_ERROR'],
    ['request.size.invalid', 400, 'VALIDATION_ERROR'],
    ['encoding.unsupported', 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ['charset.unsupported', 415, 'UNSUPPORTED_MEDIA_TYPE'],
  ])('body-parser %s → %i', async (type, status, code) => {
    const res = await request(appThrowing(Object.assign(new Error('x'), { type }))).get('/x');
    expect([res.status, res.body.error.code]).toEqual([status, code]);
  });

  test('a path parameter that is not valid percent-encoding → 400', async () => {
    const app = express();
    app.get('/m/:id', (req, res) => res.sendStatus(204));
    app.use(errorHandler({ log: silent }));
    expect((await request(app).get('/m/%E0%A4%A')).status).toBe(400);
  });

  test('a deadlock victim → 503 DEADLOCK with Retry-After', async () => {
    const err = new Error('deadlock');
    err.parent = { number: 1205 };
    const res = await request(appThrowing(err)).get('/x');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.error).toMatchObject({ code: 'SERVICE_BUSY', details: { reason: 'DEADLOCK' } });
  });
});

describe('D105: a database that is down is 503, not 500', () => {
  const sequelize = require('sequelize');
  test.each(['ConnectionRefusedError', 'HostNotFoundError', 'AccessDeniedError', 'ConnectionError'])(
    '%s → 503 DB_UNAVAILABLE with Retry-After and nothing about the server',
    async (name) => {
      const res = await request(appThrowing(new sequelize[name](new Error('connect sql01:1433')))).get('/x');
      expect([res.status, res.headers['retry-after']]).toEqual([503, '5']);
      expect(res.body.error).toMatchObject({
        code: 'SERVICE_BUSY',
        details: { reason: 'DB_UNAVAILABLE' },
      });
      expect(JSON.stringify(res.body)).not.toContain('sql01');
    },
  );

  test('a full pool stays DB_POOL; a connection lost during a statement stays 500 (it may have run)', async () => {
    const full = new sequelize.ConnectionAcquireTimeoutError(new Error('x'));
    expect((await request(appThrowing(full)).get('/x')).body.error.details.reason).toBe('DB_POOL');
    const lost = new sequelize.DatabaseError(Object.assign(new Error('x'), { code: 'ESOCKET' }));
    expect((await request(appThrowing(lost)).get('/x')).status).toBe(500);
  });
});

describe('errorHandler', () => {
  test('AppError → its status and code with requestId', async () => {
    const res = await request(appThrowing(new NotFoundError())).get('/x');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Not found.', requestId: res.headers['x-request-id'] },
    });
  });

  test('details are passed through for 409', async () => {
    const res = await request(
      appThrowing(new ConflictError(CODES.SEATS_UNAVAILABLE, 'Gone', { seatIds: [1] })),
    ).get('/x');
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ seatIds: [1] });
  });

  test('Joi error → 400 VALIDATION_ERROR with field details', async () => {
    const { error } = Joi.object({ a: Joi.number().required() }).validate({}, { abortEarly: false });
    const res = await request(appThrowing(error)).get('/x');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0]).toMatchObject({ path: 'a' });
  });

  test('unknown error → 500 INTERNAL, never the stack or SQL text', async () => {
    const err = new Error('Invalid column name SELECT * FROM [User]');
    err.sql = 'SELECT secret';
    const res = await request(appThrowing(err)).get('/x');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL');
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/SELECT|stack|User|at /);
    expect(silent.error).toHaveBeenCalled();
  });

  test('malformed JSON → 400', async () => {
    const res = await request(appThrowing(new Error('unused')))
      .post('/x')
      .set('Content-Type', 'application/json')
      .send('{"a":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('unknown route → 404 NOT_FOUND body', async () => {
    const res = await request(appThrowing(new Error('x'))).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

test('F7: an error after a streamed answer has started cuts the connection instead of hanging', async () => {
  const app = express();
  app.get('/csv', (req, res) => {
    res.write('a,b\n');
    throw new Error('halfway');
  });
  app.use(errorHandler({ log: silent }));
  await expect(request(app).get('/csv').timeout(2000)).rejects.toMatchObject({
    message: expect.stringMatching(/aborted|socket hang up/),
  });
});

describe('R31: routePattern keeps the router prefix', () => {
  const { routePattern } = require('../src/errorHandler');
  test('uses the router base saved by createRouter (Express clears baseUrl at app level)', () => {
    expect(routePattern({ routerBase: '/api/admin/cinemas', baseUrl: '', route: { path: '/:id' } })).toBe(
      '/api/admin/cinemas/:id',
    );
    expect(routePattern({ baseUrl: '/x', route: { path: '/y' } })).toBe('/x/y');
    expect(routePattern({})).toBe('unmatched');
  });
});
