'use strict';
// Routes without a module permission, and idempotent ones, in the router and in the spec.
const express = require('express');
const request = require('supertest');
const { routeTable } = require('../src/http/routeTable');
const { errorHandler } = require('../src/errorHandler');

const route = (extra) => ({
  method: 'get',
  path: '/',
  operationId: 'x',
  summary: 'X',
  response: { type: 'object' },
  handler: async () => ({ ok: true }),
  ...extra,
});
const table = (...routes) => routeTable({ base: '/t', tag: 'T', routes });

test('an unknown perm fails when the table is made', () => {
  expect(() => table(route({ perm: 'publik' }))).toThrow(/unknown perm "publik"/);
});

test('the spec says who may call, and when an Idempotency-Key is needed', () => {
  const paths = table(
    route({ perm: 'public' }),
    route({ perm: 'guest', method: 'post', path: '/mine', idempotent: true, created: true }),
    route({ perm: 'self', path: '/me' }),
  ).openapi();
  expect(paths['/t'].get).toMatchObject({ summary: 'X (no sign-in)', security: [], parameters: [] });
  expect(Object.keys(paths['/t'].get.responses)).toEqual(['200', '400', '404']);
  expect(paths['/t/mine'].post.security).toBeUndefined();
  expect(paths['/t/mine'].post.parameters).toEqual([
    expect.objectContaining({ in: 'header', name: 'Idempotency-Key', required: true }),
  ]);
  expect(Object.keys(paths['/t/mine'].post.responses)).toEqual(['201', '400', '401', '404']);
  expect(paths['/t/me'].get.responses[403]).toBeDefined();
});

test('an idempotent route refuses a request without the header and leaves the answer to its handler', async () => {
  const app = express();
  const handler = jest.fn(async (req, res) => {
    res.status(202).json({ mine: true });
    return { ignored: true };
  });
  const who = {
    authenticate: [(req, res, next) => next()],
    tenantContext: (req, res, next) => {
      req.ctx = { tenantId: 1, principalType: 'guest', guestSessionId: 4 };
      next();
    },
  };
  table(route({ perm: 'guest', method: 'post', idempotent: true, handler })).mount(app, who);
  app.use(errorHandler());
  const res = await request(app).post('/t').send({});
  expect(res.status).toBe(400);
  expect(res.body.error.details[0].path).toBe('headers.idempotency-key');
  expect(handler).not.toHaveBeenCalled();
});
