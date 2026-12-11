'use strict';
// A5.1/A43: round-trip budgets for the hot request shapes, so a change that adds statements to
// every request shows up here. Counted: statements Sequelize sends on the app pool (the context
// set and clear batches included; BEGIN/COMMIT go through the driver's transaction calls).
const request = require('supertest');
const { closeDb, getSequelize } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup } = require('./intSetup');

let app;
let A;
beforeAll(async () => {
  ({
    app,
    tenants: [A],
  } = await setup(1));
});
afterAll(() => closeDb());

async function statements(fn) {
  const counter = startQueryCounter(getSequelize());
  try {
    const res = await fn();
    expect(res.status).toBe(200);
    return counter.queries;
  } finally {
    counter.stop();
  }
}

// Each transaction costs BEGIN + context set + context clear + COMMIT around its own statements
// (D16 keeps the clear; D59 explains why the set isn't folded into the first statement).
const isContext = (q) => q.startsWith('EXEC sp_set_session_context');

test('a staff request reloads the principal in ONE statement: 5 round trips for /auth/me (was 7)', async () => {
  const sqls = await statements(() => request(app).get('/api/admin/auth/me').set('Authorization', A.auth));
  expect(sqls).toHaveLength(5);
  expect(sqls.filter((q) => !isContext(q) && !/^(BEGIN|COMMIT) TRANSACTION/.test(q))).toHaveLength(1);
});

test('a paginated staff list read stays within 13 round trips (principal + one list transaction)', async () => {
  const sqls = await statements(() =>
    request(app).get('/api/admin/users?pageSize=1').set('Authorization', A.auth),
  );
  expect(sqls.length).toBeLessThanOrEqual(13);
  expect(sqls.filter((q) => q.startsWith('BEGIN TRANSACTION'))).toHaveLength(2);
});
