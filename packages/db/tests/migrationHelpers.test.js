'use strict';
// Guarded-DDL helpers against a fake queryInterface: what they run, what they skip and what
// they refuse. The real run-twice proof against SQL Server is migrations.int.test.js.
const { QueryTypes } = require('sequelize');
const h = require('../src/migrationHelpers');

/**
 * answer(sql, replacements) → scalar for SELECTs (or a row array for dropTablesIfEmpty's
 * FK query); every non-SELECT statement is recorded in `ran`.
 */
function fakeQi(answer) {
  const ran = [];
  const sequelize = {
    query: jest.fn(async (sql, opts = {}) => {
      if (opts.type === QueryTypes.SELECT) {
        const v = answer(sql, opts.replacements || {});
        return Array.isArray(v) ? v : [{ v }];
      }
      ran.push(sql);
      return [];
    }),
  };
  return { qi: { sequelize }, ran };
}

describe('identifiers', () => {
  test('ident brackets safe names and refuses anything else', () => {
    expect(h.ident('TenantId')).toBe('[TenantId]');
    for (const bad of ['a]; DROP TABLE x;--', '1abc', 'a b', '', 'x'.repeat(129)])
      expect(() => h.ident(bad)).toThrow(/Unsafe identifier/);
  });

  test('qualified needs schema.table', () => {
    expect(h.qualified('dbo.User')).toEqual({ schema: 'dbo', table: 'User', quoted: '[dbo].[User]' });
    expect(h.oid('dbo.User')).toBe('[dbo].[User]');
    expect(() => h.qualified('User')).toThrow(/schema-qualified/);
    expect(() => h.qualified('a.b.c')).toThrow(/schema-qualified/);
  });
});

describe('guards', () => {
  test.each([
    ['createTable', (qi) => h.createTable(qi, 'dbo.X', 'CREATE TABLE dbo.X (Id INT)')],
    ['createIndex', (qi) => h.createIndex(qi, 'dbo.X', 'IX_X', 'CREATE INDEX IX_X ON dbo.X (Id)')],
    [
      'addConstraint',
      (qi) => h.addConstraint(qi, 'CK_X', 'ALTER TABLE dbo.X ADD CONSTRAINT CK_X CHECK (1=1)'),
    ],
  ])('%s runs the DDL only when the object is missing', async (_, call) => {
    const missing = fakeQi(() => 0);
    await call(missing.qi);
    expect(missing.ran).toHaveLength(1);
    const present = fakeQi(() => 1);
    await call(present.qi);
    expect(present.ran).toHaveLength(0);
  });

  test('existence checks pass names as replacements, never in the SQL text', async () => {
    const { qi } = fakeQi(() => 1);
    expect(await h.columnExists(qi, 'dbo.X', 'Name')).toBe(true);
    expect(await h.schemaExists(qi, 'sec')).toBe(true);
    expect(await h.policyExists(qi, 'sec.TenantPolicy')).toBe(true);
    for (const [sql, opts] of qi.sequelize.query.mock.calls) {
      expect(sql).not.toMatch(/Name'|'sec'|TenantPolicy'/);
      expect(opts.replacements).toBeDefined();
    }
  });

  test('rowCount is 0 for a missing table and reads metadata otherwise', async () => {
    expect(await h.rowCount(fakeQi(() => 0).qi, 'dbo.X')).toBe(0);
    const { qi } = fakeQi((sql) => (sql.includes('sys.partitions') ? '42' : 1));
    expect(await h.rowCount(qi, 'dbo.X')).toBe(42);
  });
});

describe('addTenantRls', () => {
  test('first table creates the policy with filter + both block predicates', async () => {
    const { qi, ran } = fakeQi(() => 0);
    await h.addTenantRls(qi, 'dbo.Cinema');
    expect(ran).toEqual([
      'CREATE SECURITY POLICY sec.TenantPolicy ' +
        'ADD FILTER PREDICATE sec.fn_tenant_predicate([TenantId]) ON [dbo].[Cinema], ' +
        'ADD BLOCK PREDICATE sec.fn_tenant_predicate([TenantId]) ON [dbo].[Cinema] AFTER INSERT, ' +
        'ADD BLOCK PREDICATE sec.fn_tenant_predicate([TenantId]) ON [dbo].[Cinema] AFTER UPDATE WITH (STATE = ON);',
    ]);
  });

  test('existing policy: adds only the missing predicates; none missing = no statement', async () => {
    const partial = fakeQi((sql, r) =>
      sql.includes('security_policies p JOIN') ? 1 : r.op === 'AFTER UPDATE' ? 0 : 1,
    );
    await h.addTenantRls(partial.qi, 'dbo.Tenant', 'Id');
    expect(partial.ran).toEqual([
      'ALTER SECURITY POLICY sec.TenantPolicy ADD BLOCK PREDICATE sec.fn_tenant_predicate([Id]) ON [dbo].[Tenant] AFTER UPDATE;',
    ]);
    const full = fakeQi(() => 1);
    await h.addTenantRls(full.qi, 'dbo.Tenant', 'Id');
    expect(full.ran).toEqual([]);
  });

  test('refuses an unsafe column name before running anything', async () => {
    const { qi, ran } = fakeQi(() => 0);
    await expect(h.addTenantRls(qi, 'dbo.X', 'TenantId) OR (1=1')).rejects.toThrow(/Unsafe identifier/);
    expect(ran).toEqual([]);
  });
});

describe('dropTablesIfEmpty / removeTenantRls', () => {
  test('refuses a table holding rows, naming it and the count', async () => {
    const { qi, ran } = fakeQi((sql) => (sql.includes('sys.partitions') ? 3 : 1));
    await expect(h.dropTablesIfEmpty(qi, ['dbo.A'])).rejects.toThrow(
      'Refusing to drop dbo.A: it holds 3 row(s)',
    );
    expect(ran).toEqual([]);
  });

  test('refuses while a table outside the list still references one', async () => {
    const { qi, ran } = fakeQi((sql) => {
      if (sql.includes('sys.partitions')) return 0;
      if (sql.includes('sys.foreign_keys')) return [{ fk: 'FK_B_A', child: 'dbo.B' }];
      return 1;
    });
    await expect(h.dropTablesIfEmpty(qi, ['dbo.A'])).rejects.toThrow(/still referenced by dbo\.B \(FK_B_A\)/);
    expect(ran).toEqual([]);
  });

  test('drops RLS predicates and the table in one transaction', async () => {
    const { qi, ran } = fakeQi((sql) => {
      if (sql.includes('sys.partitions')) return 0;
      if (sql.includes('sys.foreign_keys')) return [];
      if (sql.includes('target_object_id <> OBJECT_ID')) return 5; // other tables keep the policy
      return 1;
    });
    await h.dropTablesIfEmpty(qi, ['dbo.A']);
    expect(ran).toHaveLength(1);
    const [batch] = ran;
    expect(batch).toMatch(/^SET XACT_ABORT ON; BEGIN TRANSACTION;/);
    // A4.17: rows are re-checked under an exclusive lock inside the same transaction
    expect(batch).toMatch(
      /WITH \(TABLOCKX, HOLDLOCK\);\nIF EXISTS \(SELECT 1 FROM sys\.partitions[^\n]*rows > 0\)\n\s*THROW 50002/,
    );
    expect(batch).toContain(
      'ALTER SECURITY POLICY sec.TenantPolicy DROP FILTER PREDICATE ON [dbo].[A], DROP BLOCK PREDICATE ON [dbo].[A] AFTER INSERT, ' +
        'DROP BLOCK PREDICATE ON [dbo].[A] AFTER UPDATE; DROP TABLE [dbo].[A]; COMMIT TRANSACTION;',
    );
  });

  test('the last table with predicates drops the policy; no policy = nothing to do', async () => {
    const last = fakeQi((sql) => (sql.includes('target_object_id <> OBJECT_ID') ? 0 : 1));
    await h.removeTenantRls(last.qi, 'dbo.A');
    expect(last.ran).toEqual(['DROP SECURITY POLICY sec.TenantPolicy;']);
    const none = fakeQi(() => 0);
    await h.removeTenantRls(none.qi, 'dbo.A');
    expect(none.ran).toEqual([]);
  });
});
