'use strict';
// Idempotency against real SQL Server: real unique constraint, real key-range locks, RLS on.
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('node:crypto');
const { initDb, closeDb, withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');
const { testEnv } = require('../../../scripts/integration/migrator');
const { createTenant } = require('../../../scripts/integration/fixtures');
const { idempotency, respondIdempotent } = require('../src/idempotency');
const { errorHandler } = require('../src/errorHandler');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
let A;
let B;
let runs;
let app;
const flush = () => new Promise((r) => setTimeout(r, 200));
const rowsFor = (key) =>
  withSystemContext('test:idem-check', () =>
    getSequelize().query('SELECT TenantId, Status FROM dbo.IdempotencyKey WHERE [Key] = :key', {
      replacements: { key },
      type: QueryTypes.SELECT,
    }),
  );

beforeAll(async () => {
  initDb(testEnv(), { logger });
  A = await createTenant('idem-a');
  B = await createTenant('idem-b');
  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.ctx = { tenantId: req.get('x-tenant') === 'B' ? B.id : A.id, principalType: 'staff', userId: 1 };
    next();
  });
  app.post('/things', idempotency(), async (req, res) => {
    runs += 1;
    if (req.body.fail) return res.status(500).json({ error: { code: 'INTERNAL' } });
    await new Promise((r) => setTimeout(r, 300));
    return respondIdempotent(req, res, 201, async () => ({ run: runs, name: req.body.name }));
  });
  app.use(errorHandler());
});
beforeEach(() => {
  runs = 0;
});
afterAll(() => closeDb());

test('replay: same key + body returns the stored response and runs once', async () => {
  const key = randomUUID();
  const a = await request(app).post('/things').set('Idempotency-Key', key).send({ name: 'x' });
  const b = await request(app).post('/things').set('Idempotency-Key', key).send({ name: 'x' });
  expect(a.status).toBe(201);
  expect(b.body).toEqual(a.body);
  expect(b.headers['idempotent-replayed']).toBe('true');
  expect(runs).toBe(1);
});

test('reuse with a different body → 409 IDEMPOTENCY_KEY_REUSED', async () => {
  const key = randomUUID();
  await request(app).post('/things').set('Idempotency-Key', key).send({ name: 'x' });
  const res = await request(app).post('/things').set('Idempotency-Key', key).send({ name: 'y' });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
});

test('two concurrent requests with one key → exactly one handler run', async () => {
  const key = randomUUID();
  const results = await Promise.all(
    [1, 2, 3].map(() => request(app).post('/things').set('Idempotency-Key', key).send({ name: 'c' })),
  );
  expect(runs).toBe(1);
  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  for (const r of results.filter((x) => x.status !== 201)) {
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
  }
});

test('5xx deletes the row so a retry runs again', async () => {
  const key = randomUUID();
  expect((await request(app).post('/things').set('Idempotency-Key', key).send({ fail: true })).status).toBe(
    500,
  );
  await flush();
  expect(await rowsFor(key)).toHaveLength(0);
  expect((await request(app).post('/things').set('Idempotency-Key', key).send({ fail: true })).status).toBe(
    500,
  );
  expect(runs).toBe(2);
});

test('the same key in another tenant is independent and stored under that tenant', async () => {
  const key = randomUUID();
  await request(app).post('/things').set('Idempotency-Key', key).send({ name: 'x' });
  const other = await request(app)
    .post('/things')
    .set('Idempotency-Key', key)
    .set('x-tenant', 'B')
    .send({ name: 'x' });
  expect(other.status).toBe(201);
  expect(other.headers['idempotent-replayed']).toBeUndefined();
  expect(runs).toBe(2);
  expect((await rowsFor(key)).map((r) => r.TenantId).sort()).toEqual([A.id, B.id].sort());
});
