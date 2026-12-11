'use strict';
// RLS + foundation integration tests (real SQL Server, app login cbp_app). See A5 in the
// Week 1 brief: isolation, fail-closed, block predicates, no leaked context on pooled
// connections, system bypass, DATETIME2 UTC round-trip.
const {
  initDb,
  closeDb,
  withTransaction,
  withSystemContext,
  getSequelize,
  getModels,
  QueryTypes,
} = require('@cbp/db');
const { testEnv, migratorSequelize } = require('../../../scripts/integration/migrator');
const { createTenant } = require('../../../scripts/integration/fixtures');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
let A;
let B;

const select = (sql, replacements = {}) =>
  getSequelize().query(sql, { replacements, type: QueryTypes.SELECT });

beforeAll(async () => {
  initDb(testEnv({ DB_POOL_MAX: '1', DB_POOL_MIN: '0' }), { logger });
  A = await createTenant('a');
  B = await createTenant('b');
});

afterAll(() => closeDb());

describe('RLS isolation', () => {
  test('1. under tenant A, raw SELECTs return zero tenant-B rows', async () => {
    await withTransaction({ tenantId: A.id }, async () => {
      const tenants = await select('SELECT Id FROM dbo.Tenant');
      expect(tenants.map((r) => r.Id)).toEqual([A.id]);
      const settings = await select('SELECT DISTINCT TenantId FROM dbo.TenantSetting');
      expect(settings.map((r) => r.TenantId)).toEqual([A.id]);
      const users = await select('SELECT DISTINCT TenantId FROM dbo.[User]');
      expect(users.map((r) => r.TenantId)).toEqual([A.id]);
      const leak = await select('SELECT COUNT(*) AS n FROM dbo.TenantSetting WHERE TenantId = :b', {
        b: B.id,
      });
      expect(leak[0].n).toBe(0);
    });
  });

  test('2. with no context, every table in sec.TenantPolicy returns zero rows (fail closed)', async () => {
    // Read the table list from the policy itself, so every new tenant table is covered. The app
    // login can't see sys.security_predicates (no VIEW DEFINITION, on purpose: it doesn't need
    // the catalog), so the list is read with the migrator login; the counts below run as the app.
    const migrator = migratorSequelize();
    let tables;
    try {
      tables = await migrator.query(
        `SELECT DISTINCT QUOTENAME(OBJECT_SCHEMA_NAME(sp.target_object_id)) + '.' +
                QUOTENAME(OBJECT_NAME(sp.target_object_id)) AS name
           FROM sys.security_predicates sp
           JOIN sys.security_policies p ON p.object_id = sp.object_id
          WHERE p.name = N'TenantPolicy' AND p.is_enabled = 1 AND sp.predicate_type_desc = 'FILTER'`,
        { type: QueryTypes.SELECT },
      );
    } finally {
      await migrator.close();
    }
    expect(tables.length).toBeGreaterThan(30);
    const names = tables.map((t) => t.name);
    for (const required of ['[dbo].[Tenant]', '[dbo].[Cinema]', '[dbo].[UserCinema]', '[dbo].[Company]'])
      expect(names).toContain(required);
    for (const table of names) {
      // Identifier comes from sys catalog via QUOTENAME, not from input.
      const [row] = await select(`SELECT COUNT(*) AS n FROM ${table}`);
      expect({ table, n: row.n }).toEqual({ table, n: 0 });
    }
  });

  test('3. INSERT or UPDATE that sets TenantId = B under A is blocked', async () => {
    await expect(
      withTransaction({ tenantId: A.id }, () =>
        getSequelize().query(
          "INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) VALUES (:b, 'X_INJECT', '1')",
          {
            replacements: { b: B.id },
          },
        ),
      ),
    ).rejects.toThrow(/block predicate/i);

    // UPDATE one row A owns to tenant B. Its key exists only under A, so the unique key
    // (TenantId, Key) can't fire first (moving every row would collide with B's own settings
    // before the AFTER UPDATE block predicate runs): the error proves the block predicate.
    await withTransaction({ tenantId: A.id }, () =>
      getSequelize().query(
        "INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) VALUES (:a, 'X_MOVE', '1')",
        {
          replacements: { a: A.id },
        },
      ),
    );
    await expect(
      withTransaction({ tenantId: A.id }, () =>
        getSequelize().query(
          "UPDATE dbo.TenantSetting SET TenantId = :b WHERE TenantId = :a AND [Key] = 'X_MOVE'",
          {
            replacements: { a: A.id, b: B.id },
          },
        ),
      ),
    ).rejects.toThrow(/block predicate/i);
    await withSystemContext('test:verify-block', async () => {
      // This run's tenants only: earlier runs' tenants keep their own X_MOVE rows.
      const rows = await select(
        "SELECT TenantId FROM dbo.TenantSetting WHERE [Key] = 'X_MOVE' AND TenantId IN (:a, :b)",
        { a: A.id, b: B.id },
      );
      expect(rows.map((x) => x.TenantId)).toEqual([A.id]);
    });

    await withSystemContext('test:verify-block', async () => {
      const [row] = await select("SELECT COUNT(*) AS n FROM dbo.TenantSetting WHERE [Key] = 'X_INJECT'");
      expect(row.n).toBe(0);
    });
  });

  test('3b. a NULL-tenant (platform) row cannot be inserted under a tenant context', async () => {
    await expect(
      withTransaction({ tenantId: A.id }, () =>
        getSequelize().query(
          "INSERT INTO dbo.AuditLog (TenantId, Action, Entity) VALUES (NULL, 'test', 'test')",
        ),
      ),
    ).rejects.toThrow(/block predicate/i);
  });
});

describe('pooled connections never keep a context (pool max = 1)', () => {
  const visibleOutside = async () => (await select('SELECT COUNT(*) AS n FROM dbo.Tenant'))[0].n;

  test('4a. after withTransaction(A) completes', async () => {
    await withTransaction({ tenantId: A.id }, () => select('SELECT 1 AS x'));
    expect(await visibleOutside()).toBe(0);
  });

  test('4b. after withTransaction(A) throws', async () => {
    await expect(
      withTransaction({ tenantId: A.id }, async () => {
        await select('SELECT 1 AS x');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await visibleOutside()).toBe(0);
  });

  test('4c. after a SQL error inside withTransaction(A)', async () => {
    await expect(withTransaction({ tenantId: A.id }, () => select('SELECT 1/0 AS x'))).rejects.toThrow();
    expect(await visibleOutside()).toBe(0);
  });

  test('4d. after withSystemContext', async () => {
    await withSystemContext('test:pool', () => select('SELECT 1 AS x'));
    expect(await visibleOutside()).toBe(0);
  });
});

describe('system context', () => {
  test('5. withSystemContext sees both tenants and logs its reason', async () => {
    logger.info.mockClear();
    const ids = await withSystemContext('test:see-all', async () =>
      (await select('SELECT Id FROM dbo.Tenant WHERE Id IN (:ids)', { ids: [A.id, B.id] })).map((r) => r.Id),
    );
    expect(ids.sort()).toEqual([A.id, B.id].sort());
    expect(logger.info).toHaveBeenCalledWith('rls bypass', { reason: 'test:see-all' });
  });

  test('nested scopes with a different tenant are refused', async () => {
    await expect(
      withTransaction({ tenantId: A.id }, () => withTransaction({ tenantId: B.id }, async () => 1)),
    ).rejects.toThrow(/Nested transaction/);
  });
});

describe('time', () => {
  test('7. DATETIME2(3) UTC round-trip keeps milliseconds and stays UTC', async () => {
    const at = new Date('2026-12-04T23:45:30.123Z');
    const { AuditLog } = getModels();
    const read = await withSystemContext('test:datetime', async () => {
      const row = await AuditLog.create({ TenantId: A.id, Action: 'test', Entity: 'time', AtUtc: at });
      const [raw] = await select(
        'SELECT AtUtc, CONVERT(VARCHAR(23), AtUtc, 126) AS AtText, SYSUTCDATETIME() AS NowUtc FROM dbo.AuditLog WHERE Id = :id',
        { id: row.Id },
      );
      const viaModel = await AuditLog.findOne({
        where: { TenantId: A.id, Id: row.Id },
        attributes: ['AtUtc'],
      });
      return { raw, viaModel };
    });
    expect(read.raw.AtText).toBe('2026-12-04T23:45:30.123');
    expect(read.raw.AtUtc.toISOString()).toBe(at.toISOString());
    expect(read.viaModel.AtUtc.toISOString()).toBe(at.toISOString());
    expect(Math.abs(read.raw.NowUtc.getTime() - Date.now())).toBeLessThan(5 * 60 * 1000);
  });
});

describe('D13 / F3: pre-tenant auth writes for tenant users run under RLS', () => {
  const system = require('../src/system');

  test('a write carrying the wrong tenant touches nothing (filter + block predicates apply)', async () => {
    const [user] = await withSystemContext('test:f3', () =>
      select('SELECT Id FROM dbo.[User] WHERE TenantId = :a', { a: A.id }),
    );
    // Tenant B's transaction cannot see or update tenant A's user, even though the id is right.
    const n = await withTransaction({ tenantId: B.id }, () =>
      getSequelize().query(
        'UPDATE dbo.[User] SET LastLoginAtUtc = SYSUTCDATETIME() WHERE Id = :id AND TenantId = :b',
        { replacements: { id: user.Id, b: B.id }, type: QueryTypes.UPDATE },
      ),
    );
    expect(n[1]).toBe(0);
    const failure = await system.beginLoginAttempt({ userId: user.Id, tenantId: B.id });
    expect(failure).toEqual({ allowed: false, lockedNow: false, repeated: false }); // no row in B
    const [after] = await withSystemContext('test:f3', () =>
      select('SELECT FailedLoginCount FROM dbo.[User] WHERE Id = :id', { id: user.Id }),
    );
    expect(after.FailedLoginCount).toBe(0);
  });

  test('an audit row for tenant A is inserted under A’s context and cannot be written for B from A', async () => {
    await system.recordAuthAudit({ tenantId: A.id, action: 'F3_TEST' });
    const rows = await withTransaction({ tenantId: A.id }, () =>
      select("SELECT TenantId FROM dbo.AuditLog WHERE Action = 'F3_TEST'"),
    );
    expect(rows.map((r) => r.TenantId)).toContain(A.id);
    await expect(
      withTransaction({ tenantId: A.id }, () =>
        getSequelize().query(
          "INSERT INTO dbo.AuditLog (TenantId, Action, Entity) VALUES (:b, 'F3_TEST', 'Auth')",
          { replacements: { b: B.id }, type: QueryTypes.INSERT },
        ),
      ),
    ).rejects.toThrow(/block predicate/i); // A6.14: refused by RLS, not some other error
  });
});

describe('A4.1 / D51: Bypass counts only for the system login', () => {
  test('the app login setting Bypass itself sees no tenant rows (as an injected statement would)', async () => {
    // Straight on the app pool, outside withTransaction: what a stacked injection could run.
    const n = await getSequelize().transaction(async (t) => {
      const [row] = await getSequelize().query(
        `EXEC sp_set_session_context @key = N'Bypass', @value = 1;
         SELECT COUNT(*) AS n FROM dbo.Tenant WHERE Id IN (:a, :b);`,
        { replacements: { a: A.id, b: B.id }, transaction: t, type: QueryTypes.SELECT },
      );
      await getSequelize().query("EXEC sp_set_session_context @key = N'Bypass', @value = NULL;", {
        transaction: t,
      });
      return row.n;
    });
    expect(n).toBe(0);
  });

  test('withSystemContext runs on the system pool and sees both tenants', async () => {
    const who = await withSystemContext('test:who', async () => {
      const [row] = await select(
        'SELECT USER_NAME() AS u, COUNT(*) AS n FROM dbo.Tenant WHERE Id IN (:a, :b)',
        {
          a: A.id,
          b: B.id,
        },
      );
      return row;
    });
    expect(who.n).toBe(2);
    // Exactly the configured system login (cbp_system in CI), or the migrator fallback locally.
    expect(who.u.toLowerCase()).toBe(
      (process.env.DB_SYSTEM_USER || process.env.DB_MIGRATION_USER).toLowerCase(),
    );
  });
});

describe('R12 / D51: append-only tables', () => {
  const inA = (sql) => withTransaction({ tenantId: A.id }, () => getSequelize().query(sql));
  test.each([
    ['AuditLog UPDATE', 'UPDATE dbo.AuditLog SET Action = Action WHERE 1 = 0;', /append-only/],
    ['AuditLog DELETE', 'DELETE FROM dbo.AuditLog WHERE 1 = 0;', /append-only/],
    ['SeatStatusHistory DELETE', 'DELETE FROM dbo.SeatStatusHistory WHERE 1 = 0;', /append-only/],
    ['ShowTaxRule DELETE', 'DELETE FROM dbo.ShowTaxRule WHERE 1 = 0;', /never deleted/],
    [
      'ShowTaxRule amount change',
      'UPDATE dbo.ShowTaxRule SET AmountPaise = 0 WHERE 1 = 0;',
      /only be closed/,
    ],
  ])('%s is refused', async (_label, sql, message) => {
    await expect(inA(sql)).rejects.toThrow(message);
  });
  test('closing a ShowTaxRule version is allowed', async () => {
    await expect(
      inA(
        'UPDATE dbo.ShowTaxRule SET EffectiveToUtc = SYSUTCDATETIME(), UpdatedAtUtc = SYSUTCDATETIME() WHERE 1 = 0;',
      ),
    ).resolves.toBeDefined();
  });
});
