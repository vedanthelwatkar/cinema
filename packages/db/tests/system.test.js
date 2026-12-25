'use strict';
// D13/F3: which context each pre-tenant write runs in, and that every write filters TenantId.
jest.mock('../src/context', () => ({
  withSystemContext: jest.fn((reason, fn) => fn()),
  withTransaction: jest.fn((ctx, fn) => fn()),
}));
jest.mock('../src/state', () => {
  const calls = [];
  const query = jest.fn(async (sql, { bind }) => {
    calls.push({ sql, bind });
    if (/^\s*UPDATE/.test(sql) && !/OUTPUT/.test(sql)) return [undefined, 1];
    if (/SELECT FamilyId, TenantId/.test(sql)) return [{ FamilyId: 'fam', TenantId: 10 }];
    if (/FROM dbo\.TenantDomain/.test(sql)) return /^made-up/.test(bind.host) ? [] : [{ TenantId: 10 }];
    return [{ id: 7, userId: 1, tenantId: 10, locked: 0 }];
  });
  return { sequelize: () => ({ query }), logger: () => ({ info() {} }), __calls: calls };
});

const context = require('../src/context');
const state = require('../src/state');
const system = require('../src/system');

const writes = () => state.__calls.filter((c) => /^\s*(UPDATE|INSERT)/.test(c.sql));

beforeEach(() => {
  jest.clearAllMocks();
  state.__calls.length = 0;
});

const tenantWrites = [
  [
    'completeLogin',
    () =>
      system.completeLogin({
        userId: 1,
        tenantId: 10,
        passwordHashRead: 'h',
        tokenHash: 't',
        familyId: 'f',
        ttlSeconds: 60,
      }),
  ],
  ['beginLoginAttempt', () => system.beginLoginAttempt({ userId: 1, tenantId: 10 })],
  ['clearLoginFailures', () => system.clearLoginFailures({ userId: 1, tenantId: 10 })],
  [
    'rotateRefreshToken',
    () =>
      system.rotateRefreshToken({
        oldId: 1,
        tenantId: 10,
        userId: 1,
        familyId: 'f',
        newTokenHash: 'n',
        ttlSeconds: 60,
      }),
  ],
  ['revokeRefreshFamily', () => system.revokeRefreshFamily({ familyId: 'f', tenantId: 10 })],
  ['findOwnPassword', () => system.findOwnPassword({ userId: 1, tenantId: 10 })],
  [
    'changeOwnPassword',
    () =>
      system.changeOwnPassword({
        userId: 1,
        tenantId: 10,
        passwordHashRead: 'h',
        tokenVersionRead: 3,
        newPasswordHash: 'n',
        tokenHash: 't',
        familyId: 'f',
        ttlSeconds: 60,
        familyMaxAgeSeconds: 600,
      }),
  ],
  ['recordAuthAudit', () => system.recordAuthAudit({ tenantId: 10, userId: 1, action: 'X' })],
];

test.each(tenantWrites)(
  '%s for a tenant user runs in that tenant’s RLS transaction, never Bypass',
  async (_, call) => {
    await call();
    expect(context.withTransaction).toHaveBeenCalledWith({ tenantId: 10 }, expect.any(Function));
    expect(context.withSystemContext).not.toHaveBeenCalled();
    for (const w of writes()) {
      expect(w.bind.tenantId).toBe(10);
      if (!/^\s*INSERT INTO dbo\.(RefreshToken|EmailOutbox|AuditLog)/.test(w.sql))
        expect(w.sql).toMatch(/TenantId = \$tenantId/);
    }
  },
);

test('platform rows (TenantId NULL) are written under Bypass with a NULL-safe tenant filter', async () => {
  await system.completeLogin({
    userId: 3,
    tenantId: null,
    passwordHashRead: 'h',
    tokenHash: 't',
    familyId: 'f',
    ttlSeconds: 60,
  });
  expect(context.withSystemContext).toHaveBeenCalledWith('auth:login-success', expect.any(Function));
  expect(context.withTransaction).not.toHaveBeenCalled();
  const userUpdate = writes().find((w) => /UPDATE dbo\.\[User\]/.test(w.sql));
  expect(userUpdate.sql).toMatch(/TenantId IS NULL AND \$tenantId IS NULL/);
  expect(userUpdate.bind.tenantId).toBeNull();
});

test('unknown-account audit (no tenant) goes through Bypass', async () => {
  await system.recordAuthAudit({ action: 'LOGIN_FAILED' });
  expect(context.withSystemContext).toHaveBeenCalledWith('auth:audit', expect.any(Function));
});

test('logout looks the token up under Bypass, then revokes in the token’s tenant transaction', async () => {
  await system.revokeRefreshToken('hash', 'LOGOUT');
  expect(context.withSystemContext).toHaveBeenCalledWith('auth:refresh-revoke-lookup', expect.any(Function));
  expect(context.withTransaction).toHaveBeenCalledWith({ tenantId: 10 }, expect.any(Function));
  expect(writes()[0].bind).toMatchObject({ familyId: 'fam', tenantId: 10, reason: 'LOGOUT' });
});

describe('A5.5: host → tenant cache', () => {
  const hostReads = () => state.__calls.filter((c) => /FROM dbo\.TenantDomain/.test(c.sql));

  beforeEach(() => system.clearHostCache());

  test('a host is looked up once per TTL, and the bypass is logged at debug', async () => {
    let t = 0;
    system.clearHostCache({ now: () => t });
    expect(await system.resolveTenantByHost('a.example')).toBe(10);
    expect(await system.resolveTenantByHost('a.example')).toBe(10);
    expect(hostReads()).toHaveLength(1);
    expect(context.withSystemContext).toHaveBeenCalledWith('tenant:resolve-host', expect.any(Function), {
      level: 'debug',
    });
    t = system.HOST_CACHE_TTL_MS;
    await system.resolveTenantByHost('a.example');
    expect(hostReads()).toHaveLength(2);
  });

  test('the cache is bounded: the least recently used host is evicted first', async () => {
    system.clearHostCache({ max: 2 });
    await system.resolveTenantByHost('a');
    await system.resolveTenantByHost('b');
    await system.resolveTenantByHost('a'); // a is now the most recent
    await system.resolveTenantByHost('c'); // evicts b
    expect(hostReads()).toHaveLength(3);
    await system.resolveTenantByHost('a');
    expect(hostReads()).toHaveLength(3);
    await system.resolveTenantByHost('b');
    expect(hostReads()).toHaveLength(4);
  });

  test('visitors who ask at the same moment share one lookup; a failed one is not kept', async () => {
    const all = await Promise.all(Array.from({ length: 50 }, () => system.resolveTenantByHost('busy')));
    expect(new Set(all)).toEqual(new Set([10]));
    expect(hostReads()).toHaveLength(1);
    context.withSystemContext.mockRejectedValueOnce(new Error('down'));
    await expect(system.resolveTenantByHost('later')).rejects.toThrow('down');
    expect(await system.resolveTenantByHost('later')).toBe(10);
  });

  test('unknown hosts are cached too, and never push out a real one', async () => {
    system.clearHostCache({ max: 2 });
    await system.resolveTenantByHost('real');
    for (const n of [1, 2, 3]) expect(await system.resolveTenantByHost(`made-up${n}`)).toBeNull();
    await system.resolveTenantByHost('made-up3');
    expect(hostReads()).toHaveLength(4);
    expect(await system.resolveTenantByHost('real')).toBe(10);
    expect(hostReads()).toHaveLength(4);
  });

  test('hosts are normalised before the cache and the query; junk never reaches either', async () => {
    for (const v of ['A.Example', 'a.example:8443', 'a.example.', '  a.example  '])
      await system.resolveTenantByHost(v);
    expect(hostReads()).toHaveLength(1);
    expect(hostReads()[0].bind.host).toBe('a.example');
    for (const bad of ['', 'a b', 'x'.repeat(254), 'a/b', null])
      expect(await system.resolveTenantByHost(bad)).toBeNull();
    expect(hostReads()).toHaveLength(1);
  });
});
