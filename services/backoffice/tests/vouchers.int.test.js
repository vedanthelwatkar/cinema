'use strict';
// Vouchers for staff on real SQL Server (docs/backoffice.md → Vouchers, D142): who may do what, the rules and codes that
// are stored, the download, and the bookings made with one. What a voucher takes off: booking-core's voucher.int.test.js.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { randomUUID } = require('node:crypto');
const { closeDb, getSequelize, withSystemContext } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { coreSetup, GOLD_PAISE } = require('../../../packages/booking-core/tests/coreSetup');
const { sql } = require('./intSetup');

const API = '/api/admin/vouchers';
const PASSWORD = 'seeded user passphrase';
let t;
let other;
let here;
let elsewhere;
let names = 0;

const get = (path, query = {}, auth = t.A.auth) =>
  request(t.app).get(`${API}${path}`).query(query).set('Authorization', auth);
const send = (method, path, body, auth = t.A.auth) =>
  request(t.app)[method](`${API}${path}`).set('Authorization', auth).send(body);
const input = (extra) => {
  names += 1;
  return {
    name: `Voucher ${names}`,
    codeType: 'SHARED',
    code: `CODE-${names}`,
    discountType: 'FLAT',
    valuePaise: 5000,
    validFromUtc: new Date(Date.now() - 36e5).toISOString(),
    validToUtc: new Date(Date.now() + 864e5).toISOString(),
    ...extra,
  };
};
async function make(extra) {
  const res = await send('post', '', input(extra));
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return res.body;
}
const problems = (res) => [res.status, (res.body.error.details ?? []).map((d) => d.path)];
const codesOf = async (id, auth) => {
  const res = await get(`/${id}/codes/download`, {}, auth);
  return { res, lines: res.text.trim().split('\r\n') };
};

async function manager(cinemaId) {
  const email = `voucher-manager-${randomUUID()}@example.test`;
  const role = await t.call('post', '/roles', {
    name: `vouchers_${randomUUID().slice(0, 8)}`,
    permissions: { Vouchers: ['read', 'create', 'edit'], Bookings: ['read'] },
  });
  await withSystemContext('test:seed-voucher-staff', async () => {
    const [u] = await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) OUTPUT INSERTED.Id AS id VALUES (:t, :e, :h, 'Seeded')`,
      { t: t.A.id, e: email, h: bcrypt.hashSync(PASSWORD, 4) },
    );
    await sql('INSERT INTO dbo.UserRole (TenantId, UserId, RoleId) VALUES (:t, :u, :r)', {
      t: t.A.id,
      u: u.id,
      r: role.id,
    });
    await sql('INSERT INTO dbo.UserCinema (TenantId, UserId, CinemaId) VALUES (:t, :u, :c)', {
      t: t.A.id,
      u: u.id,
      c: cinemaId,
    });
  });
  return t.login(email, PASSWORD);
}

/** A free ticket bought with the code. */
async function buy(code, show, label) {
  const guest = await t.guest();
  const { id } = await t.booking.hold(t.ctx, guest, { showId: show.id, seatIds: t.ids(label) });
  await t.booking.applyVoucher(t.ctx, guest, id, code);
  const [{ Id }] = await t.rows('SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', { id });
  return (await t.booking.confirm(t.ctx, Id)).publicId.toLowerCase();
}

beforeAll(async () => {
  t = await coreSetup();
  const first = await t.call('get', `/cinemas/${t.cinemaId}`);
  other = await t.call('post', '/cinemas', {
    companyId: first.companyId,
    code: 'CORE2',
    name: 'Other Cinema',
    addressLine1: 'Main Road',
    stateId: first.stateId,
    cityId: first.cityId,
    timeZoneId: first.timeZoneId,
  });
  here = await manager(t.cinemaId);
  elsewhere = await manager(other.id);
});
afterAll(() => closeDb());

test('one code for everybody: stored as typed in capitals, read, changed and switched off', async () => {
  const made = await make({
    code: ' diwali-50 ',
    minOrderPaise: 10000,
    usesPerCode: 100,
    perCustomerLimit: 1,
    cinemaIds: [t.cinemaId],
    movieIds: [t.movieId],
    seatCategoryIds: [t.gold, t.silver],
  });
  expect(made).toMatchObject({
    code: 'DIWALI-50',
    codeCount: 1,
    usedCount: 0,
    valuePaise: 5000,
    percentBps: null,
    usesPerCode: 100,
    isActive: true,
    cinemaIds: [t.cinemaId],
    movieIds: [t.movieId],
    seatCategoryIds: [t.gold, t.silver],
  });
  expect((await get(`/${made.id}`)).body).toEqual(made);
  const changed = await send('put', `/${made.id}`, {
    ...made,
    code: undefined,
    codeType: undefined,
    discountType: 'PERCENT',
    valuePaise: null,
    percentBps: 1250,
    maxDiscountPaise: 7500,
    movieIds: [],
    seatCategoryIds: [t.gold],
  });
  expect([changed.status, changed.body.error]).toEqual([200, undefined]);
  expect(changed.body).toMatchObject({
    code: 'DIWALI-50',
    percentBps: 1250,
    maxDiscountPaise: 7500,
    movieIds: [],
    seatCategoryIds: [t.gold],
  });
  // A rule that is left out isn't taken off without a word.
  expect(problems(await send('put', `/${made.id}`, { ...changed.body, usesPerCode: undefined }))).toEqual([
    400,
    ['body.usesPerCode'],
  ]);
  // Somebody who still has the first version.
  const stale = await send('put', `/${made.id}`, made);
  expect([stale.status, stale.body.error.code]).toEqual([409, 'STALE_WRITE']);
  const { rowVersion } = changed.body;
  const off = await send('post', `/${made.id}/deactivate`, { rowVersion });
  expect(off.body.isActive).toBe(false);
  expect((await send('post', `/${made.id}/activate`, { rowVersion })).status).toBe(409);
  const audits = await t.rows(
    "SELECT Action FROM dbo.AuditLog WHERE TenantId = :t AND Entity = 'voucher' AND EntityId = :id ORDER BY Id",
    { id: String(made.id) },
  );
  expect(audits.map((a) => a.Action)).toEqual(['VOUCHER_CREATED', 'VOUCHER_CHANGED', 'VOUCHER_DEACTIVATED']);
});

test('what is refused, field by field', async () => {
  const closed = await t.call('post', '/masters/seat-categories', {
    name: 'Closed',
    code: 'CLOSED',
    colorHex: '#000000',
  });
  await t.call('post', `/masters/seat-categories/${closed.id}/deactivate`, { rowVersion: closed.rowVersion });
  for (const [extra, ...paths] of [
    [{ valuePaise: null }, 'body.valuePaise'],
    [{ valuePaise: 0 }, 'body.valuePaise'],
    [{ percentBps: 10 }, 'body.percentBps'],
    [{ maxDiscountPaise: 10 }, 'body.maxDiscountPaise'],
    [{ discountType: 'PERCENT' }, 'body.percentBps', 'body.valuePaise'],
    [{ discountType: 'PERCENT', valuePaise: null, percentBps: 10001 }, 'body.percentBps'],
    [{ validToUtc: new Date(0).toISOString() }, 'body.validToUtc'],
    [{ code: null }, 'body.code'],
    [{ code: 'AB' }, 'body.code'],
    [{ code: 'A B C' }, 'body.code'],
    [{ code: '-ABC' }, 'body.code'],
    // Free for everybody who hears of it: only with a number.
    [{ discountType: 'PERCENT', valuePaise: null, percentBps: 10000 }, 'body.usesPerCode'],
    [{ codeCount: 5 }, 'body.codeCount'],
    [{ codeType: 'GENERATED' }, 'body.code', 'body.codeCount'],
    [{ codeType: 'GENERATED', code: null, codeCount: 5001 }, 'body.codeCount'],
    [{ codeType: 'GENERATED', code: null, codeCount: 1, usesPerCode: 2 }, 'body.usesPerCode'],
    [{ cinemaIds: [2147483647] }, 'body.cinemaIds.0'],
    [{ seatCategoryIds: [t.gold, closed.id] }, 'body.seatCategoryIds.1'],
  ])
    expect(problems(await send('post', '', input(extra)))).toEqual([400, paths]);
  const first = await make();
  const sameName = await send('post', '', input({ name: first.name }));
  expect([sameName.status, sameName.body.error.details]).toEqual([409, { field: 'name' }]);
  const sameCode = await send('post', '', input({ code: first.code.toLowerCase() }));
  expect([sameCode.status, sameCode.body.error.details]).toEqual([409, { field: 'code' }]);
});

test('generated codes: as many as asked for, all different, only in the download, which is audited', async () => {
  const made = await make({ codeType: 'GENERATED', code: null, codeCount: 500, codePrefix: 'vip-' });
  expect(made).toMatchObject({ code: null, codeCount: 500, usesPerCode: 1 });
  const { res, lines } = await codesOf(made.id);
  expect(res.headers['content-type']).toMatch(/^text\/csv/);
  expect(res.headers['content-disposition']).toBe(`attachment; filename="voucher-${made.id}-codes.csv"`);
  expect(res.headers['cache-control']).toBe('private, no-store');
  expect(lines[0]).toBe('Code,Used');
  expect(new Set(lines.slice(1)).size).toBe(500);
  for (const line of lines.slice(1)) expect(line).toMatch(/^VIP-[0-9A-HJKMNP-TV-Z]{10},no$/);
  const more = await send('post', `/${made.id}/codes`, { rowVersion: made.rowVersion, codeCount: 4500 });
  expect(more.body.codeCount).toBe(5000);
  // The second click of a double click, and one code too many.
  expect(
    (await send('post', `/${made.id}/codes`, { rowVersion: made.rowVersion, codeCount: 1 })).status,
  ).toBe(409);
  expect(
    problems(await send('post', `/${made.id}/codes`, { rowVersion: more.body.rowVersion, codeCount: 1 })),
  ).toEqual([400, ['body.codeCount']]);
  expect((await get(`/${made.id}`)).body.codeCount).toBe(5000);
  const [{ n }] = await t.rows(
    "SELECT COUNT(*) AS n FROM dbo.AuditLog WHERE TenantId = :t AND Entity = 'voucher' AND EntityId = :id AND Action = 'VOUCHER_CODES_DOWNLOADED'",
    { id: String(made.id) },
  );
  expect(n).toBe(1);
  const shared = await make();
  const wrong = await send('post', `/${shared.id}/codes`, { rowVersion: shared.rowVersion, codeCount: 1 });
  expect([wrong.status, wrong.body.error.details]).toEqual([409, { reason: 'SHARED_CODE' }]);
});

test('found by a part of the name or by a whole code; another company finds nothing', async () => {
  const made = await make({ name: 'Monsoon 100% offer', codeType: 'GENERATED', code: null, codeCount: 2 });
  const [code] = (await codesOf(made.id)).lines[1].split(',');
  for (const q of ['soon 100% of', code, code.toLowerCase()])
    expect((await get('', { q })).body.items.map((v) => v.id)).toEqual([made.id]);
  expect((await get('', { q: code.slice(0, 9) })).body.total).toBe(0);
  expect((await get('', { q: 'Monsoon' }, t.B.auth)).body.total).toBe(0);
  for (const path of ['', '/usage', '/codes/download'])
    expect((await get(`/${made.id}${path}`, {}, t.B.auth)).status).toBe(404);
});

test('staff of some cinemas see vouchers, but change none and get no codes', async () => {
  const made = await make({ codeType: 'GENERATED', code: null, codeCount: 1 });
  expect((await get(`/${made.id}`, {}, here)).status).toBe(200);
  expect((await get('', {}, here)).status).toBe(200);
  const { rowVersion } = made;
  const refused = await Promise.all([
    send('post', '', input(), here),
    send('put', `/${made.id}`, { ...input(), code: undefined, codeType: undefined, rowVersion }, here),
    send('post', `/${made.id}/codes`, { rowVersion, codeCount: 1 }, here),
    send('post', `/${made.id}/deactivate`, { rowVersion }, here),
    get(`/${made.id}/codes/download`, {}, here),
  ]);
  expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
  expect((await get(`/${made.id}`)).body).toEqual(made);
});

test('where it was used: newest first, only of the caller’s cinemas, the same statements for any page', async () => {
  const made = await make({
    discountType: 'PERCENT',
    valuePaise: null,
    percentBps: 10000,
    usesPerCode: 10,
  });
  const show = await t.openShow();
  const [first, second] = [await buy(made.code, show, 'A1'), await buy(made.code, show, 'A2')];
  const { body } = await get(`/${made.id}/usage`);
  expect(body).toMatchObject({ total: 2, page: 1, totalDiscountPaise: 2 * GOLD_PAISE });
  expect(body.items.map((u) => u.bookingId.toLowerCase())).toEqual([second, first]);
  expect(body.items[0]).toMatchObject({
    status: 'CONFIRMED',
    code: made.code,
    cinema: 'Core Cinema',
    totalPaise: GOLD_PAISE,
    discountPaise: GOLD_PAISE,
    timeZone: 'Asia/Kolkata',
  });
  expect(JSON.stringify(body)).not.toMatch(/mobile|email/i);
  expect((await get(`/${made.id}/usage`, {}, here)).body.total).toBe(2);
  expect((await get(`/${made.id}/usage`, {}, elsewhere)).body).toMatchObject({
    total: 0,
    items: [],
    totalDiscountPaise: 0,
  });
  expect((await get(`/${made.id}/usage`, { page: 9 })).body).toMatchObject({ total: 2, items: [] });
  const statements = async (pageSize) => {
    const counter = startQueryCounter(getSequelize());
    try {
      expect((await get(`/${made.id}/usage`, { pageSize })).status).toBe(200);
      return counter.count;
    } finally {
      counter.stop();
    }
  };
  expect(await statements(100)).toBe(await statements(1));
  expect((await get(`/${made.id}`)).body.usedCount).toBe(2);

  // The booking's own page: the price, the discount and the code.
  const booking = await t.call('get', `/bookings/${first}`);
  expect(booking).toMatchObject({
    totalPaise: GOLD_PAISE,
    discountPaise: GOLD_PAISE,
    voucherCode: made.code,
    payments: [],
  });
});
