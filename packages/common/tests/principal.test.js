'use strict';
// Staff principal: cinema restriction (D38). Tenant-wide system roles → cinemaIds null; anyone
// else gets their UserCinema rows (none → [] → sees no cinema). tenantContext fails closed.
const mockQueries = [];
let mockRoleRows = [];
let mockCinemaRows = [];
jest.mock('@cbp/db', () => ({
  withTransaction: async (ctx, fn) => fn(),
  QueryTypes: { SELECT: 'SELECT' },
  getSequelize: () => ({
    query: async (sql, { replacements }) => {
      mockQueries.push({ sql, replacements });
      if (sql.includes('FROM dbo.[User]'))
        return [{ Id: 7, Email: 'u@a.test', Name: 'U', Status: 'ACTIVE', TenantStatus: 'ACTIVE' }];
      if (sql.includes('FROM dbo.UserRole')) return mockRoleRows;
      if (sql.includes('FROM dbo.UserCinema')) return mockCinemaRows;
      throw new Error(`unexpected SQL ${sql}`);
    },
  }),
}));
jest.mock('@cbp/db/system', () => ({}));

const { loadStaffPrincipal } = require('../src/auth/principal');
const { tenantContext } = require('../src/auth/middleware');

const claims = { userId: 7, tenantId: 10, iat: 2000000000 };
const role = (name, isSystem = true) => ({
  RoleName: name,
  IsSystem: isSystem,
  Module: 'Cinemas',
  CanRead: true,
});

beforeEach(() => {
  mockQueries.length = 0;
  mockRoleRows = [];
  mockCinemaRows = [];
});

test.each(['tenant_admin', 'accountant', 'report_viewer'])(
  '%s is tenant-wide: no UserCinema query',
  async (r) => {
    mockRoleRows = [role(r)];
    const p = await loadStaffPrincipal(claims);
    expect(p.cinemaIds).toBeNull();
    expect(mockQueries.some((q) => q.sql.includes('UserCinema'))).toBe(false);
  },
);

test('a cinema manager gets their cinemas, tenant-filtered', async () => {
  mockRoleRows = [role('cinema_manager')];
  mockCinemaRows = [{ CinemaId: 3 }, { CinemaId: 5 }];
  const p = await loadStaffPrincipal(claims);
  expect(p.cinemaIds).toEqual([3, 5]);
  const q = mockQueries.find((x) => x.sql.includes('UserCinema'));
  expect(q.sql).toMatch(/uc\.TenantId = :tenantId AND uc\.UserId = :userId/);
  expect(q.replacements).toEqual({ tenantId: 10, userId: 7 });
});

test('no cinemas and no tenant-wide role → [] (sees nothing)', async () => {
  mockRoleRows = [role('box_office')];
  expect((await loadStaffPrincipal(claims)).cinemaIds).toEqual([]);
});

test('a custom (non-system) role named like a tenant-wide one does not widen scope', async () => {
  mockRoleRows = [role('report_viewer', false)];
  expect((await loadStaffPrincipal(claims)).cinemaIds).toEqual([]);
});

test('tenantContext: null passes through; a missing field fails closed to []', () => {
  const run = (principal) => {
    const req = { principal, principalType: 'staff' };
    tenantContext()(req, {}, () => {});
    return req.ctx.cinemaIds;
  };
  expect(run({ tenantId: 10, userId: 1, cinemaIds: null })).toBeNull();
  expect(run({ tenantId: 10, userId: 1, cinemaIds: [4] })).toEqual([4]);
  expect(run({ tenantId: 10, userId: 1 })).toEqual([]);
});

test('a restricted role combined with a tenant-wide one stays restricted', async () => {
  mockRoleRows = [role('cinema_manager'), role('report_viewer')];
  mockCinemaRows = [{ CinemaId: 3 }];
  expect((await loadStaffPrincipal(claims)).cinemaIds).toEqual([3]);
});

test('tenant_admin with any other role is tenant-wide; accountant + report_viewer too', async () => {
  mockRoleRows = [role('tenant_admin'), role('cinema_manager')];
  expect((await loadStaffPrincipal(claims)).cinemaIds).toBeNull();
  mockRoleRows = [role('accountant'), role('report_viewer')];
  expect((await loadStaffPrincipal(claims)).cinemaIds).toBeNull();
});
