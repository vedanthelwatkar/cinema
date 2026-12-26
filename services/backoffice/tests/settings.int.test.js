'use strict';
// The company's settings on real SQL Server: two saves at once, another company, rows that aren't there.
const request = require('supertest');
const { closeDb, withTransaction, getSequelize, QueryTypes } = require('@cbp/db');
const { TENANT_SETTING_DEFAULTS } = require('@cbp/common/constants');
const { setup } = require('./intSetup');

const URL = '/api/admin/settings';
let app;
let A;
let B;
const get = async (t) => (await request(app).get(URL).set('Authorization', t.auth)).body;
const put = (t, body) => request(app).put(URL).set('Authorization', t.auth).send(body);
const rows = (t, text) =>
  withTransaction({ tenantId: t.id }, () =>
    getSequelize().query(text, { replacements: { t: t.id }, type: QueryTypes.SELECT }),
  );
const stored = async (t) =>
  Object.fromEntries(
    (await rows(t, 'SELECT [Key], Value FROM dbo.TenantSetting WHERE TenantId = :t')).map((r) => [
      r.Key,
      r.Value,
    ]),
  );

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
});
afterAll(() => closeDb());

test('two saves at the same moment: one wins, the other is told; the other company is untouched', async () => {
  const seen = await get(A);
  const both = await Promise.all([12, 13].map((holdMinutes) => put(A, { ...seen, holdMinutes })));
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(both.find((r) => r.status === 409).body.error.code).toBe('STALE_WRITE');
  const won = both.find((r) => r.status === 200).body;
  expect(await get(A)).toEqual(won);
  expect((await stored(A)).HOLD_TTL_SECONDS).toBe(String(won.holdMinutes * 60));
  expect(await stored(B)).toEqual(TENANT_SETTING_DEFAULTS);
});

test('missing rows: the defaults are shown, and of two first saves one makes the rows', async () => {
  await rows(B, 'DELETE FROM dbo.TenantSetting WHERE TenantId = :t');
  const seen = await get(B);
  expect(seen).toMatchObject({ holdMinutes: 10, businessDayStartHour: 6, rowVersion: 'AAAAAAAAAAA=' });
  const both = await Promise.all([7, 8].map((maxSeatsPerBooking) => put(B, { ...seen, maxSeatsPerBooking })));
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  const won = both.find((r) => r.status === 200).body;
  expect(await stored(B)).toEqual({
    ...TENANT_SETTING_DEFAULTS,
    MAX_SEATS_PER_BOOKING: String(won.maxSeatsPerBooking),
  });
  // Midnight is one of the business hours every database has.
  const midnight = await put(B, { ...won, businessDayStartHour: 0 });
  expect(midnight.status).toBe(200);
  expect((await stored(B)).BUSINESS_DAY_START_HOUR).toBe('0');
});
