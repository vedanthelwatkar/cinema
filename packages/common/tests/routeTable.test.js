'use strict';
// Routes without a module permission, and idempotent ones, in the router and in the spec.
const express = require('express');
const request = require('supertest');
const Joi = require('joi');
const { routeTable, pageOf, cursorPageOf } = require('../src/http/routeTable');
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

test('permissions, limits and bodies: in the router and in the spec', async () => {
  const limiter = jest.fn((req, res, next) => next());
  const id = Joi.number().integer().min(1).required();
  const t = table(
    route({ perm: ['Masters', 'read'], path: '/:id', schema: { params: { id } }, response: 'Thing' }),
    route({
      perm: ['Masters', ['create', 'edit']],
      method: 'post',
      created: true,
      limit: true,
      schema: { body: { name: Joi.string().required() } },
      conflict: 'DUPLICATE',
      unprocessable: 'UNPROCESSABLE',
      handler: async (req) => ({ name: req.body.name }),
    }),
    route({
      perm: ['Masters', 'delete'],
      method: 'delete',
      path: '/:id',
      status: 204,
      schema: { params: { id } },
    }),
    route({ perm: 'self', schema: { query: Joi.object({ a: id, b: Joi.string() }).or('a', 'b') } }),
  );
  const app = express();
  app.use(express.json());
  let permissions = { Masters: ['read', 'edit'] };
  t.mount(app, {
    authenticate: (req, res, next) => next(),
    tenantContext: (req, res, next) => {
      req.ctx = { tenantId: 1, principalType: 'staff', userId: 2, permissions };
      next();
    },
    limiter,
  });
  app.use(errorHandler());
  expect((await request(app).get('/t/5')).body).toEqual({ ok: true });
  expect((await request(app).get('/t/x')).status).toBe(400);
  expect(limiter).not.toHaveBeenCalled();
  const made = await request(app).post('/t').send({ name: 'A' });
  expect([made.status, made.body, limiter.mock.calls.length]).toEqual([201, { name: 'A' }, 1]);
  expect((await request(app).delete('/t/5')).status).toBe(403);
  permissions = { Masters: ['delete'] };
  expect((await request(app).delete('/t/5')).status).toBe(204);

  const paths = t.openapi();
  expect(paths['/t/{id}'].get.parameters).toEqual([
    { in: 'path', name: 'id', required: true, schema: { type: 'integer', minimum: 1 } },
  ]);
  expect(paths['/t/{id}'].delete.responses[204]).toEqual({ description: 'Done' });
  expect(paths['/t'].post.summary).toBe('X (Masters:create or Masters:edit)');
  expect(Object.keys(paths['/t'].post.responses)).toEqual(
    expect.arrayContaining(['201', '409', '422', '429']),
  );
  expect(paths['/t'].post.requestBody.required).toBe(true);
  expect(paths['/t'].get.parameters.map((p) => [p.name, p.required])).toEqual([
    ['a', true],
    ['b', false],
  ]);
});

test('page schemas name their items', () => {
  expect(pageOf('Thing').properties.items.items).toEqual({ $ref: '#/components/schemas/Thing' });
  expect(cursorPageOf('Thing').required).toContain('nextCursor');
});
