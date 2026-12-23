'use strict';
// D103: GET /address/pincodes/:pin on real SQL Server, over rows the loader script put there.
const request = require('supertest');
const { closeDb, getSequelize } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { clientMasters, PIN } = require('../../../scripts/integration/clientMasters');
const { setup } = require('./intSetup');

let app;
let tenants;
let migrator;
let client;
const get = (pin, query = {}, auth = tenants[0].auth) =>
  request(app).get(`/api/admin/address/pincodes/${pin}`).set('Authorization', auth).query(query);

beforeAll(async () => {
  ({ app, tenants } = await setup(2));
  migrator = migratorSequelize();
  client = clientMasters(migrator);
  await client.createSource();
  await client.load();
});
afterAll(async () => {
  await client.clean();
  await migrator.close();
  await closeDb();
});

test('reviewed areas only, with state, district and the city where known', async () => {
  const res = await get(PIN);
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ page: 1, pageSize: 25, total: 2 });
  const [alpha, beta] = res.body.items;
  expect(alpha).toMatchObject({
    id: 900001,
    name: 'Alpha',
    stateName: 'Maharashtra',
    districtName: 'Fixture East',
    cityId: 900001,
    cityName: 'Fixture Nagar',
    villageName: null,
  });
  // its unreviewed mapping to a city is not offered
  expect(beta).toMatchObject({
    name: 'Beta',
    districtName: 'Fixture West',
    cityId: null,
    cityName: null,
    villageName: 'Fixture Budruk',
  });
});

test('every company reads the same shared list; an anonymous caller does not', async () => {
  const [a, b] = [await get(PIN), await get(PIN, {}, tenants[1].auth)];
  expect(b.body).toEqual(a.body);
  expect((await request(app).get(`/api/admin/address/pincodes/${PIN}`)).status).toBe(401);
});

test('an unreviewed or unknown PIN is an empty page; a malformed one is 400', async () => {
  for (const pin of ['999902', '999999']) {
    const res = await get(pin);
    expect([res.status, res.body.items, res.body.total]).toEqual([200, [], 0]);
  }
  for (const pin of ['012345', '4000531', 'abcdef']) expect((await get(pin)).status).toBe(400);
  expect((await get(PIN, { pageSize: 101 })).status).toBe(400);
});

test('pageSize=1 and pageSize=100 send the same statements, and pages do not overlap', async () => {
  const count = async (query) => {
    const counter = startQueryCounter(getSequelize());
    try {
      const res = await get(PIN, query);
      return { names: res.body.items.map((i) => i.name), count: counter.count };
    } finally {
      counter.stop();
    }
  };
  const small = await count({ pageSize: 1 });
  const big = await count({ pageSize: 100 });
  expect(small.names).toEqual(['Alpha']);
  expect(big.names).toEqual(['Alpha', 'Beta']);
  expect(big.count).toBe(small.count);
  expect((await count({ pageSize: 1, page: 2 })).names).toEqual(['Beta']);
});
