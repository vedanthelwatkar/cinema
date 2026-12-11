'use strict';
// Staff principal: cinema restriction (D38). Tenant-wide system roles → cinemaIds null; anyone
// else gets their UserCinema rows (none → [] → sees no cinema). tenantContext fails closed.
const mockQueries = [];
let mockRoleRows = [];
let mockCinemaRows = [];
let mockUser;
let mockPlatformAdmin = null;
jest.mock('@cbp/db', () => ({
  withTransaction: async (ctx, fn) => fn(),
  QueryTypes: { SELECT: 'SELECT' },
  getSequelize: () => ({
    query: async (sql, { replacements }) => {
      mockQueries.push({ sql, replacements });
      if (!sql.includes('FROM dbo.[User]')) throw new Error(`unexpected SQL ${sql}`);
      // One statement (A5.1): roles and cinemas come back as FOR JSON columns, NULL when empty.
      if (!mockUser) return [];
      const json = (rows) => (rows.length ? JSON.stringify(rows) : null);
      return [{ ...mockUser, RolesJson: json(mockRoleRows), CinemasJson: json(mockCinemaRows) }];
    },
  }),
}));
jest.mock('@cbp/db/system', () => ({ loadPlatformAdmin: async () => mockPlatformAdmin }));

const { loadStaffPrincipal } = require('../src/auth/principal');
const { tenantContext } = require('../src/auth/middleware');

const claims = { userId: 7, tenantId: 10, iat: 2000000000, tokenVersion: 3 };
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
  mockUser = {
    Id: 7,
    Email: 'u@a.test',
    Name: 'U',
    Status: 'ACTIVE',
    TenantStatus: 'ACTIVE',
    TokenVersion: 3,
  };
  mockPlatformAdmin = null;
});

test.each(['tenant_admin', 'accountant', 'report_viewer'])(
  '%s is tenant-wide: cinemaIds null even with cinema rows; one query (A5.1)',
  async (r) => {
    mockRoleRows = [role(r)];
    mockCinemaRows = [{ CinemaId: 3 }];
    const p = await loadStaffPrincipal(claims);
    expect(p.cinemaIds).toBeNull();
    expect(mockQueries).toHaveLength(1);
  },
);

test('a cinema manager gets their cinemas, tenant-filtered', async () => {
  mockRoleRows = [role('cinema_manager')];
  mockCinemaRows = [{ CinemaId: 3 }, { CinemaId: 5 }];
  const p = await loadStaffPrincipal(claims);
  expect(p.cinemaIds).toEqual([3, 5]);
  const [q] = mockQueries;
  expect(q.sql).toMatch(/uc\.TenantId = u\.TenantId AND uc\.UserId = u\.Id/);
  expect(q.sql).toMatch(/u\.TenantId = :tenantId AND u\.Id = :userId/);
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

describe('session checks on every request (A6)', () => {
  test('tenant staff: a stale token version or a missing user → 401; inactive user or tenant → 403', async () => {
    await expect(loadStaffPrincipal({ ...claims, tokenVersion: 2 })).rejects.toMatchObject({ status: 401 });
    mockUser = null;
    await expect(loadStaffPrincipal(claims)).rejects.toMatchObject({ status: 401 });
    mockUser = { Id: 7, Status: 'INACTIVE', TenantStatus: 'ACTIVE', TokenVersion: 3 };
    await expect(loadStaffPrincipal(claims)).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_INACTIVE' });
    mockUser = { Id: 7, Status: 'ACTIVE', TenantStatus: 'SUSPENDED', TokenVersion: 3 };
    await expect(loadStaffPrincipal(claims)).rejects.toMatchObject({ status: 403 });
  });

  test('platform admin: current version → principal with no tenant permissions; stale → 401; inactive → 403', async () => {
    const pa = { userId: 1, tenantId: null, tokenVersion: 0 };
    await expect(loadStaffPrincipal(pa)).rejects.toMatchObject({ status: 401 }); // no such admin
    mockPlatformAdmin = { Id: 1, Email: 'root@p.test', Name: 'Root', Status: 'ACTIVE', TokenVersion: 0 };
    const p = await loadStaffPrincipal(pa);
    expect(p).toMatchObject({
      userId: 1,
      tenantId: null,
      isPlatformAdmin: true,
      permissions: {},
      cinemaIds: null,
    });
    await expect(loadStaffPrincipal({ ...pa, tokenVersion: 1 })).rejects.toMatchObject({ status: 401 });
    mockPlatformAdmin = { ...mockPlatformAdmin, Status: 'INACTIVE' };
    await expect(loadStaffPrincipal(pa)).rejects.toMatchObject({ status: 403 });
  });
});

test.todo(
  'Week 5 (customer auth): a customer token whose ver is behind Customer.TokenVersion is refused (TODO in src/auth/principal.js)',
);
