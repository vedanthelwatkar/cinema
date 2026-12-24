'use strict';
// scripts/db/load-test-tax-rates.js against real SQL Server: every state and price gets one complete rate,
// and a table that has rates is left alone. All in a transaction that is rolled back.
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { loadTestTaxRates } = require('../../../scripts/db/load-test-tax-rates');

const MIGRATION = '202612291000-client-tax-procedure.js';
const UNDO = new Error('undo');
let db;
beforeAll(() => {
  db = migratorSequelize();
});
afterAll(() => db.close());

/** Runs `fn` with the rate table empty and the migration recorded (globalSetup records none), then undoes all. */
const inScratch = (fn) =>
  db
    .transaction(async () => {
      await db.query(`IF OBJECT_ID('dbo.SequelizeMeta') IS NULL
        CREATE TABLE dbo.SequelizeMeta (name NVARCHAR(255) NOT NULL PRIMARY KEY);`);
      await db.query('DELETE dbo.SequelizeMeta WHERE name = :name; DELETE dbo.State_Tax_Master;', {
        replacements: { name: MIGRATION },
      });
      await fn(() =>
        db.query('INSERT INTO dbo.SequelizeMeta (name) VALUES (:name)', {
          replacements: { name: MIGRATION },
        }),
      );
      throw UNDO;
    })
    .catch((err) => {
      if (err !== UNDO) throw err;
    });

test('loads once: one complete rate per state for low, high and in-between prices', () =>
  inScratch(async (recordMigration) => {
    await recordMigration();
    const [[{ states }]] = await db.query(
      'SELECT COUNT(DISTINCT GSTStateCode) AS states FROM Master.State WHERE GSTStateCode IS NOT NULL',
    );
    expect(states).toBeGreaterThan(30);
    expect(await loadTestTaxRates(db)).toBe(states * 2);
    expect(await loadTestTaxRates(db)).toBe(0);
    const [[{ rates }]] = await db.query('SELECT COUNT(*) AS rates FROM dbo.State_Tax_Master');
    expect(rates).toBe(states * 2);
    // The migration login can't run the procedure, so its own lookup is repeated here: exactly one rate per
    // state for each price, every amount given, every type known.
    const [found] = await db.query(`SELECT p.Price, COUNT(*) AS n
        FROM dbo.State_Tax_Master r
        JOIN (VALUES (0.01), (100), (100.01), (110), (5000)) p (Price) ON p.Price BETWEEN r.Price_From AND r.Price_To
       WHERE r.Effective_DateFrom <= GETDATE() AND r.Effective_DateTo = '19990101'
         AND r.CGST + r.SGST + r.SC_Nett + r.Marathi_SC_Nett + r.LBET_OT + r.LBET_EN + r.LBET_TM + r.TMC + r.CESS
             + r.REBATE_ON_SGST IS NOT NULL
         AND CONCAT(r.CGST_TYPE, r.SGST_TYPE, r.LBET_OT_TYPE, r.LBET_EN_TYPE, r.LBET_TM_TYPE, r.REBATE_TYPE) = 'PPPPPP'
         AND CONCAT(r.SC_TYPE, r.Marathi_SC_TYPE, r.TMC_TYPE, r.CESS_TYPE) = 'FFFF'
       GROUP BY p.Price`);
    expect(found.map((r) => r.n)).toEqual(Array(5).fill(states));
  }));

test('changes nothing when any rate exists', () =>
  inScratch(async (recordMigration) => {
    await recordMigration();
    await db.query("INSERT INTO dbo.State_Tax_Master (ID, State_Code, State_Name) VALUES (1, '27', 'REAL');");
    expect(await loadTestTaxRates(db)).toBe(0);
    const [rows] = await db.query('SELECT State_Name FROM dbo.State_Tax_Master');
    expect(rows).toEqual([{ State_Name: 'REAL' }]);
  }));

test('refuses a database where our migration is not recorded', () =>
  inScratch(async () => {
    await expect(loadTestTaxRates(db)).rejects.toThrow(/db:migrate first/);
  }));
