'use strict';
// The settings through the real app over the fake database; saves at the same moment: settings.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    TenantSetting: { UQ: ['TenantId', 'Key'] },
    Tenant: {},
    CinemaBusinessHours: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { TENANT_SETTING_DEFAULTS } = require('@cbp/common/constants');
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A } = require('./helpers');

const URL = '/api/admin/settings';
const { TenantSetting, Tenant, CinemaBusinessHours } = db.__models;
const DEFAULTS = {
  holdMinutes: 10,
  maxSeatsPerBooking: 10,
  maxHeldSeatsPerAddress: 40,
  businessDayStartHour: 6,
};
const EMPTY = 'AAAAAAAAAAA=';
let app;
const get = async (p = ADMIN_A) => request(app).get(URL).set('Authorization', bearer(p));
const put = (body, p = ADMIN_A) => request(app).put(URL).set('Authorization', bearer(p)).send(body);
const seed = (values = TENANT_SETTING_DEFAULTS, tenantId = 10) =>
  Object.entries(values).forEach(([Key, Value], i) => {
    const RowVersion = Buffer.alloc(8);
    // Not in the order of the rows: the highest one counts, not the last.
    RowVersion.writeUInt32BE(0x01000000 + (i === 1 ? 900 : i), 4);
    TenantSetting.rows.push({
      Id: TenantSetting.rows.length + 1,
      TenantId: tenantId,
      Key,
      Value,
      RowVersion,
    });
  });
const stored = (tenantId = 10) =>
  Object.fromEntries(TenantSetting.rows.filter((r) => r.TenantId === tenantId).map((r) => [r.Key, r.Value]));

beforeEach(() => {
  TenantSetting.rows.length = 0;
  Tenant.rows.length = 0;
  Tenant.rows.push({ Id: 10 }, { Id: 20 });
  CinemaBusinessHours.rows.length = 0;
  CinemaBusinessHours.rows.push(
    { Id: 1, IsActive: true, BusinessDayStartTime: '00:00:00' },
    { Id: 2, IsActive: true, BusinessDayStartTime: '06:00:00' },
    { Id: 3, IsActive: false, BusinessDayStartTime: '05:00:00' },
  );
  audit.mockClear();
  db.__log.length = 0;
  app = makeApp();
});

test('reads all four; the version is the highest of the rows', async () => {
  seed();
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ ...DEFAULTS, rowVersion: TenantSetting.rows[1].RowVersion.toString('base64') });
});

test('missing rows show the defaults, and a save makes them', async () => {
  expect((await get()).body).toEqual({ ...DEFAULTS, rowVersion: EMPTY });
  const res = await put({ ...DEFAULTS, holdMinutes: 12, rowVersion: EMPTY });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ ...DEFAULTS, holdMinutes: 12 });
  expect(stored()).toEqual({ ...TENANT_SETTING_DEFAULTS, HOLD_TTL_SECONDS: '720' });
  expect((await get()).body).toEqual(res.body);
  expect(refused(await put({ ...DEFAULTS, rowVersion: EMPTY }), 409).code).toBe('STALE_WRITE');
});

test('writes only what changed, one save at a time, and audits before and after', async () => {
  seed();
  seed(TENANT_SETTING_DEFAULTS, 20);
  const { rowVersion } = (await get()).body;
  const versions = TenantSetting.rows.map((r) => r.RowVersion.toString('hex'));
  db.__log.length = 0;
  const res = await put({ ...DEFAULTS, maxSeatsPerBooking: 8, rowVersion });
  expect(res.status).toBe(200);
  expect(res.body.rowVersion).not.toBe(rowVersion);
  expect(TenantSetting.rows.filter((r, i) => r.RowVersion.toString('hex') !== versions[i])).toEqual([
    expect.objectContaining({ TenantId: 10, Key: 'MAX_SEATS_PER_BOOKING', Value: '8', UpdatedBy: 1 }),
  ]);
  expect(db.__log.slice(0, 2)).toEqual([
    { model: 'Tenant', op: 'findOne', hint: 'UPDLOCK' },
    { model: 'TenantSetting', op: 'findAll', hint: 'READCOMMITTEDLOCK' },
  ]);
  expect(audit).toHaveBeenCalledTimes(1);
  expect(audit.mock.calls[0][1]).toMatchObject({
    action: 'SETTINGS_UPDATED',
    before: DEFAULTS,
    after: { ...DEFAULTS, maxSeatsPerBooking: 8 },
  });
});

test('a hold time that isn’t whole minutes stays until the minutes are changed', async () => {
  seed({ ...TENANT_SETTING_DEFAULTS, HOLD_TTL_SECONDS: '450' });
  const first = (await get()).body;
  expect(first.holdMinutes).toBe(8);
  const second = (await put({ ...first, businessDayStartHour: 0 })).body;
  expect(stored()).toMatchObject({ HOLD_TTL_SECONDS: '450', BUSINESS_DAY_START_HOUR: '0' });
  await put({ ...second, holdMinutes: 9 });
  expect(stored().HOLD_TTL_SECONDS).toBe('540');
});

test('a new start of the day needs active business hours; an old one never blocks a save', async () => {
  seed({ ...TENANT_SETTING_DEFAULTS, BUSINESS_DAY_START_HOUR: '5' });
  const seen = (await get()).body;
  const saved = await put({ ...seen, holdMinutes: 12 });
  expect(saved.status).toBe(200);
  for (const businessDayStartHour of [4, 7]) {
    const error = refused(await put({ ...saved.body, businessDayStartHour }), 400);
    expect(error.details.map((d) => d.path)).toEqual(['body.businessDayStartHour']);
  }
  expect((await put({ ...saved.body, businessDayStartHour: 6 })).status).toBe(200);
});

test('saving the same again writes nothing', async () => {
  seed();
  const seen = (await get()).body;
  expect((await put(seen)).body).toEqual(seen);
  expect(audit).not.toHaveBeenCalled();
});

test('what is refused', async () => {
  seed();
  const { rowVersion } = (await get()).body;
  for (const [wrong, path] of [
    [{ holdMinutes: 0 }, 'body.holdMinutes'],
    [{ holdMinutes: 61 }, 'body.holdMinutes'],
    [{ holdMinutes: 1.5 }, 'body.holdMinutes'],
    [{ maxSeatsPerBooking: 51 }, 'body.maxSeatsPerBooking'],
    [{ maxSeatsPerBooking: null }, 'body.maxSeatsPerBooking'],
    [{ maxHeldSeatsPerAddress: 1001 }, 'body.maxHeldSeatsPerAddress'],
    [{ maxHeldSeatsPerAddress: 9 }, 'body.maxHeldSeatsPerAddress'],
    [{ businessDayStartHour: 24 }, 'body.businessDayStartHour'],
    [{ businessDayStartHour: undefined }, 'body.businessDayStartHour'],
    [{ rowVersion: undefined }, 'body.rowVersion'],
  ]) {
    const error = refused(await put({ ...DEFAULTS, rowVersion, ...wrong }), 400);
    expect(error.details.map((d) => d.path)).toEqual([path]);
  }
  expect(refused(await put({ ...DEFAULTS, rowVersion: 'AAAAAAAAAAE=' }), 409).code).toBe('STALE_WRITE');
  expect(stored()).toEqual(TENANT_SETTING_DEFAULTS);
  expect(audit).not.toHaveBeenCalled();
});

test('each company its own; no permission 403; staff of some cinemas may only look', async () => {
  seed();
  seed({ ...TENANT_SETTING_DEFAULTS, HOLD_TTL_SECONDS: '300' }, 20);
  const other = (await get(ADMIN_B)).body;
  expect(other.holdMinutes).toBe(5);
  expect((await put({ ...other, holdMinutes: 7 }, ADMIN_B)).status).toBe(200);
  expect(stored()).toEqual(TENANT_SETTING_DEFAULTS);
  const body = (await get()).body;
  refused(await get(BOX_A), 403);
  refused(await put(body, BOX_A), 403);
  await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
    expect((await get()).status).toBe(200);
    refused(await put(body), 403);
  });
});
