'use strict';
// Vouchers through the real app over the fake database: what is accepted, who may write, and what is stored. The codes'
// statements on real SQL Server: vouchers.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Voucher: { UQ_Voucher_TenantId_Name: ['TenantId', 'Name'] },
    VoucherCode: { UQ_VoucherCode_TenantId_Code: ['TenantId', 'Code'] },
    VoucherScope: {},
    Cinema: {},
    Movie: {},
    SeatCategory: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A } = require('./helpers');

const { Voucher, VoucherCode, VoucherScope, Cinema } = db.__models;
const BASE = '/api/admin/vouchers';
const shared = {
  name: 'Diwali',
  codeType: 'SHARED',
  code: 'diwali-50',
  discountType: 'FLAT',
  valuePaise: 5000,
  validFromUtc: '2027-01-01T00:00:00.000Z',
  validToUtc: '2027-02-01T00:00:00.000Z',
};
const generated = { ...shared, name: 'Many', codeType: 'GENERATED', code: null, codeCount: 3 };

let app;
let usage;
const call = (method, path, body, p = ADMIN_A) =>
  request(app)[method](`${BASE}${path}`).set('Authorization', bearer(p)).send(body);
const make = async (body = shared) => {
  const res = await call('post', '', body);
  expect(res.status).toBe(201);
  return res.body;
};
const paths = (res, status = 400) => refused(res, status).details.map((d) => d.path);

beforeEach(() => {
  for (const m of [Voucher, VoucherCode, VoucherScope, Cinema]) m.rows.length = 0;
  Cinema.rows.push(
    { Id: 100, TenantId: 10, IsActive: true },
    { Id: 101, TenantId: 10, IsActive: false },
    { Id: 200, TenantId: 20, IsActive: true },
  );
  audit.mockClear();
  usage = [];
  db.__setSql((sql, { bind }) => {
    const codes = VoucherCode.rows.filter((c) => c.TenantId === bind.tenantId);
    if (sql.startsWith('INSERT INTO dbo.VoucherCode')) {
      for (const Code of JSON.parse(bind.codes)) {
        if (codes.some((c) => c.Code === Code))
          throw new db.UniqueConstraintError({ parent: { message: "'UQ_VoucherCode_TenantId_Code'" } });
        VoucherCode.rows.push({
          Id: VoucherCode.rows.length + 1,
          TenantId: bind.tenantId,
          VoucherId: bind.voucherId,
          Code,
        });
      }
      return [{ n: JSON.parse(bind.codes).length }];
    }
    if (sql.includes('AS CodeCount'))
      return JSON.parse(bind.ids).map((Id) => {
        const own = codes.filter((c) => c.VoucherId === Id);
        const isShared = Voucher.rows.find((v) => v.Id === Id).CodeType === 'SHARED';
        return { Id, CodeCount: own.length, UsedCount: 0, Code: isShared ? own[0].Code : null };
      });
    if (sql.includes('AS IsUsed'))
      return codes
        .filter((c) => c.VoucherId === bind.voucherId)
        .map((c, i) => ({ Code: c.Code, IsUsed: i === 0 ? 1 : 0 }));
    usage.push(bind);
    return [{ Total: 0, TotalDiscount: 0, PublicId: null }];
  });
  app = makeApp();
});

test('a shared code: in capitals, with its limits, audited; found by its code', async () => {
  const made = await make({ ...shared, cinemaIds: [100], usesPerCode: 10 });
  expect(made).toMatchObject({
    code: 'DIWALI-50',
    codeCount: 1,
    usesPerCode: 10,
    isActive: true,
    cinemaIds: [100],
    movieIds: [],
  });
  expect(audit.mock.calls[0][1]).toMatchObject({ action: 'VOUCHER_CREATED', entityId: made.id });
  await make(generated);
  const found = async (query) => (await call('get', query)).body.items.map((v) => v.id);
  expect(await found('?q=diwali-50')).toEqual([made.id]);
  expect(await found('?isActive=false')).toEqual([]);
  expect((await call('get', `/${made.id}`)).body).toEqual(made);
});

test('what doesn’t belong together is refused, field by field, and nothing is stored', async () => {
  for (const [extra, ...expected] of [
    [{ valuePaise: null }, 'body.valuePaise'],
    [{ percentBps: 10, maxDiscountPaise: 10 }, 'body.percentBps', 'body.maxDiscountPaise'],
    [{ discountType: 'PERCENT' }, 'body.percentBps', 'body.valuePaise'],
    [{ discountType: 'PERCENT', valuePaise: null, percentBps: 10000 }, 'body.usesPerCode'],
    [{ validToUtc: shared.validFromUtc }, 'body.validToUtc'],
    [{ code: null, codeCount: 2, codePrefix: 'A' }, 'body.code', 'body.codeCount', 'body.codePrefix'],
    [{ code: '-ABC' }, 'body.code'],
    [{ codeType: 'GENERATED' }, 'body.code', 'body.codeCount'],
    [{ codeType: 'GENERATED', code: null, codeCount: 1, usesPerCode: 2 }, 'body.usesPerCode'],
    [{ cinemaIds: [100, 101, 200] }, 'body.cinemaIds.1', 'body.cinemaIds.2'],
  ])
    expect(paths(await call('post', '', { ...shared, ...extra }))).toEqual(expected);
  expect([Voucher.rows, VoucherCode.rows]).toEqual([[], []]);
  await make();
  expect(refused(await call('post', '', { ...shared, code: 'OTHER' }), 409).details).toEqual({
    field: 'name',
  });
  expect(refused(await call('post', '', { ...shared, name: 'Other' }), 409).details).toEqual({
    field: 'code',
  });
});

test('a change says every rule and names the version it saw', async () => {
  const made = await make({ ...shared, usesPerCode: 10, cinemaIds: [100] });
  const { usesPerCode, ...rest } = made;
  expect(paths(await call('put', `/${made.id}`, rest))).toEqual(['body.usesPerCode']);
  const changed = await call('put', `/${made.id}`, { ...made, usesPerCode: usesPerCode + 1, cinemaIds: [] });
  expect([changed.status, changed.body.usesPerCode, changed.body.cinemaIds]).toEqual([200, 11, []]);
  expect(refused(await call('put', `/${made.id}`, made), 409).code).toBe('STALE_WRITE');
  const off = await call('post', `/${made.id}/deactivate`, { rowVersion: changed.body.rowVersion });
  expect(off.body.isActive).toBe(false);
  const on = await call('post', `/${made.id}/activate`, { rowVersion: off.body.rowVersion });
  expect(on.body.isActive).toBe(true);
});

test('generated codes: one booking each, more on request, and only in the download', async () => {
  const made = await make({ ...generated, codePrefix: 'vip-' });
  expect(made).toMatchObject({ code: null, codeCount: 3, usesPerCode: 1 });
  const more = { rowVersion: made.rowVersion, codeCount: 4998 };
  expect(paths(await call('post', `/${made.id}/codes`, more))).toEqual(['body.codeCount']);
  const added = await call('post', `/${made.id}/codes`, { ...more, codeCount: 2 });
  expect([added.status, added.body.codeCount]).toEqual([200, 5]);
  const one = await make();
  const wrong = await call('post', `/${one.id}/codes`, { rowVersion: one.rowVersion, codeCount: 1 });
  expect(refused(wrong, 409).details).toEqual({ reason: 'SHARED_CODE' });

  const file = await call('get', `/${made.id}/codes/download`);
  expect(file.headers['cache-control']).toBe('private, no-store');
  const lines = file.text.trim().split('\r\n');
  expect(lines).toHaveLength(6);
  // The first random character is a letter that no spreadsheet reads as part of a number.
  expect(lines[1]).toMatch(/^VIP-[A-DF-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z]{9},yes$/);
  expect(lines[2]).toMatch(/,no$/);
  expect(audit.mock.lastCall[1]).toMatchObject({
    action: 'VOUCHER_CODES_DOWNLOADED',
    after: { codeCount: 5 },
  });
});

test('staff of some cinemas read, with their own cinemas’ bookings; other companies find nothing', async () => {
  const made = await make(generated);
  await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
    expect((await call('get', `/${made.id}`)).status).toBe(200);
    expect((await call('get', `/${made.id}/usage?page=2&pageSize=10`)).body).toEqual({
      items: [],
      page: 2,
      pageSize: 10,
      total: 0,
      totalDiscountPaise: 0,
    });
    expect(usage).toMatchObject([{ voucherId: made.id, cinemaIds: '[100]', skip: 10, take: 10 }]);
    refused(await call('post', '', shared), 403);
    refused(await call('get', `/${made.id}/codes/download`), 403);
    refused(await call('post', `/${made.id}/codes`, { rowVersion: made.rowVersion, codeCount: 1 }), 403);
  });
  refused(await call('get', `/${made.id}/codes/download`, undefined, BOX_A), 403);
  for (const path of ['', '/usage', '/codes/download'])
    refused(await call('get', `/${made.id}${path}`, undefined, ADMIN_B), 404);
});
