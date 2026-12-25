'use strict';
// D104: the DBA's rate loader (scripts/load-client-tax-rates.sql) and the migration's down(), against real
// SQL Server. Every test runs in a transaction that is rolled back or cleans up its own rows, so the
// database is left as it was. The loader's source is a made-up table here instead of a second database,
// which the test logins can't reach; the rest of the script runs as it is.
const fs = require('node:fs');
const path = require('node:path');
const { QueryTypes } = require('sequelize');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const migration = require('../migrations/202612291000-client-tax-procedure');

const SOURCE = 'dbo.TestTaxRateSource';
const script = fs
  .readFileSync(path.join(__dirname, '..', 'scripts', 'load-client-tax-rates.sql'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/^:on error exit$/m, '')
  .replace(/^GO$/m, '')
  .replaceAll('[$(Source)].dbo.State_Tax_Master', SOURCE)
  .replaceAll('$(Source)', 'not-a-database');

let db;
const raw = (sql) => db.query(sql, { type: QueryTypes.RAW });
const rows = (sql) => db.query(sql, { type: QueryTypes.SELECT });
const load = () => rows(script);
const MINE = 'SELECT * FROM dbo.State_Tax_Master WHERE ID BETWEEN 910001 AND 910099 ORDER BY ID';
const clear = () => raw('DELETE dbo.State_Tax_Master WHERE ID BETWEEN 910001 AND 910099;');
/** One rate: 5 % CGST and SGST and nothing else unless `over` says so. */
const rate = (id, over = {}) => ({
  ID: id,
  State_Code: '31',
  State_Name: 'TEST',
  Price_From: 0,
  Price_To: 105,
  CGST: 5,
  CGST_TYPE: 'P',
  SGST: 5,
  SGST_TYPE: 'P',
  ...Object.fromEntries(
    ['SC_Nett', 'REBATE_ON_SGST', 'LBET_OT', 'LBET_EN', 'LBET_TM', 'TMC', 'CESS'].map((c) => [c, 0]),
  ),
  Effective_DateFrom: '20200101',
  Effective_DateTo: '19990101',
  ...over,
});
const insert = async (table, list) => {
  for (const r of list)
    await db.getQueryInterface().bulkInsert({ tableName: table.split('.')[1], schema: 'dbo' }, [r]);
};
const source = async (...list) => {
  await raw(`DELETE ${SOURCE};`); // tenancy-check: allow the test's own table
  await insert(SOURCE, list);
};
const warnings = (out, warning) => out.filter((r) => r.Warning === warning);

beforeAll(async () => {
  db = migratorSequelize();
  await raw('DROP TABLE IF EXISTS dbo.TestTaxRateSource;');
  await raw('SELECT TOP 0 * INTO dbo.TestTaxRateSource FROM dbo.State_Tax_Master;');
  await clear();
});
afterEach(clear);
afterAll(async () => {
  await raw('DROP TABLE IF EXISTS dbo.TestTaxRateSource;');
  await db.close();
});

describe('load-client-tax-rates.sql', () => {
  test('the first run copies every value, a second run adds nothing', async () => {
    await source(
      rate(910001),
      rate(910002, { Price_From: 118, Price_To: 99999, SC_Nett: 1.11, SC_TYPE: 'F' }),
    );
    const names = warnings(await load(), 'No tax rate for state').map((r) => r.GSTStateCode);
    expect(names).not.toContain('31');
    const copied = await rows(MINE);
    expect(copied).toEqual(await rows('SELECT * FROM dbo.TestTaxRateSource ORDER BY ID'));
    expect(copied).toHaveLength(2);
    await load();
    expect(await rows(MINE)).toEqual(copied);
  });

  test('a row that differs stops it: nothing written, not even the new rows', async () => {
    await source(rate(910001));
    await load();
    const before = await rows(MINE);
    await source(rate(910001, { CGST: 6 }), rate(910002, { Price_From: 118, Price_To: 99999 }));
    await expect(load()).rejects.toThrow(/Rows here differ from the source.*Nothing was changed/);
    expect(await rows(MINE)).toEqual(before);
  });

  test('two rates that tie stop it; not when only one is still in force or the price bands differ', async () => {
    await source(rate(910001), rate(910002, { Price_To: 200 }));
    await expect(load()).rejects.toThrow(/same price and date/);
    expect(await rows(MINE)).toEqual([]);
    await source(
      rate(910001, { Effective_DateTo: '20210101' }),
      rate(910002),
      rate(910003, { Price_From: 118, Price_To: 200 }),
    );
    await load();
    expect(await rows(MINE)).toHaveLength(3);
  });

  test.each([
    ['CGST'],
    ['SGST'],
    ['TMC'],
    ['CESS'],
    ['LBET_TM'],
    ['Marathi_SC_Nett', 'Marathi_SC_TYPE'],
    ['REBATE_ON_SGST', 'REBATE_TYPE'],
    ['SC_Nett', 'SC_TYPE'],
  ])(
    'an amount of %s with an unknown or missing type stops it; a zero may have none',
    async (column, type = `${column}_TYPE`) => {
      for (const bad of ['X', null]) {
        await source(rate(910001, { [column]: 2, [type]: bad }));
        await expect(load()).rejects.toThrow(/type is not P or F/);
        expect(await rows(MINE)).toEqual([]);
      }
      await source(rate(910001, { [column]: 0, [type]: null }));
      await load();
      expect(await rows(MINE)).toHaveLength(1);
    },
  );

  test('an empty price, date or amount stops it; the Marathi amount only counts in Maharashtra', async () => {
    for (const column of ['Price_To', 'Effective_DateTo', 'SC_Nett', 'LBET_EN']) {
      await source(rate(910001, { [column]: null }));
      await expect(load()).rejects.toThrow(/empty price, date or amount/);
      expect(await rows(MINE)).toEqual([]);
    }
    await source(rate(910001, { State_Code: '27', Price_From: 106, Marathi_SC_Nett: null }));
    await expect(load()).rejects.toThrow(/empty price, date or amount/);
    await source(rate(910001, { Marathi_SC_Nett: null }));
    await load();
    expect(await rows(MINE)).toHaveLength(1);
  });

  test('rows already here are checked too: types, overlaps, states without a rate today; only warnings', async () => {
    await source();
    await insert('dbo.State_Tax_Master', [
      rate(910001, { Price_From: 118, Price_To: 99999 }), // never closed: beats the newer one
      rate(910002, { Price_From: 100, Price_To: 99999, Effective_DateFrom: '20250101' }),
      rate(910003, { Price_To: 99, TMC: 3, TMC_TYPE: 'X' }),
      rate(910004, { Price_To: 99, Effective_DateFrom: '20100101', Effective_DateTo: '20191231' }), // closed
    ]);
    const out = await load();
    expect(warnings(out, 'Overlapping rates')).toEqual([
      expect.objectContaining({ State_Code: '31', UsedId: 910001, IgnoredId: 910002 }),
    ]);
    expect(warnings(out, 'Unknown type, read as rupees')).toEqual([
      expect.objectContaining({ ID: 910003, Tax: 'TMC', TaxType: 'X' }),
    ]);
    await clear();
    // Lakshadweep (31) has rows, but none in force today
    await insert('dbo.State_Tax_Master', [
      rate(910001, { Effective_DateTo: '20210101' }),
      rate(910002, { Effective_DateFrom: '29990101' }),
    ]);
    const states = warnings(await load(), 'No tax rate for state').map((r) => r.GSTStateCode);
    expect(states).toContain('31');
  });
});

describe('down()', () => {
  /** Run `fn` with a query interface bound to one transaction, which is always rolled back. */
  async function rolledBack(fn) {
    const transaction = await db.transaction();
    const query = (sql, options) => db.query(sql, { ...options, transaction });
    try {
      await fn({ sequelize: { query } }, query);
    } finally {
      await transaction.rollback();
    }
  }
  const present = () =>
    rows(
      "SELECT OBJECT_ID('dbo.State_Tax_Master') AS t, OBJECT_DEFINITION(OBJECT_ID('dbo.Calculate_Movie_Tax')) AS p",
    );

  test('refuses while a rate exists, and keeps the procedure', async () => {
    const before = await present();
    await insert('dbo.State_Tax_Master', [rate(910001)]);
    await rolledBack((qi) =>
      expect(migration.down(qi)).rejects.toThrow(/Refusing to drop dbo.State_Tax_Master/),
    );
    expect(await present()).toEqual(before);
    expect(await rows(MINE)).toHaveLength(1);
  });

  test("refuses when the client's newer procedure replaced ours; up() leaves that one alone", async () => {
    const before = await present();
    await rolledBack(async (qi, query) => {
      await query('ALTER PROCEDURE dbo.Calculate_Movie_Tax AS SELECT 1 AS Replaced;');
      await expect(migration.down(qi)).rejects.toThrow(/not the version this migration created/);
      await migration.up(qi);
      const [[now]] = await query("SELECT OBJECT_DEFINITION(OBJECT_ID('dbo.Calculate_Movie_Tax')) AS p");
      expect(now.p).toContain('Replaced');
    });
    expect(await present()).toEqual(before);
  });
});
