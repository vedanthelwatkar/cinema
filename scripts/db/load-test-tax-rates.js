'use strict';
// Made-up ticket tax rates for a development database, so dbo.Calculate_Movie_Tax answers there without
// the client's data (D104):  npm run db:test-tax-rates
//
// THE RATES ARE INVENTED: never use them to check a real amount. The client's own come from
// packages/db/scripts/load-client-tax-rates.sql. Refuses production and other machines (guards.js), and a
// database our migrations did not create. When the table holds any rate it changes nothing.
// To replace these by the client's: DELETE dbo.State_Tax_Master WHERE State_Name = 'MADE UP'; then their script.
//
// Connects with the migration login of packages/db/.env. NODE_ENV comes from the environment or from
// backoffice's .env, the service that calls the procedure.
const path = require('node:path');
const { loadEnv, loadDotEnv, parts } = require('@cbp/common/env');
const { createSequelize } = require('@cbp/db/sequelize');
const { testTaxRatesProblems } = require('./guards');

const MIGRATION = '202612291000-client-tax-procedure.js';

// Every state with a GST code, two price bands that leave no price without a rate. The states with rules of
// their own in the procedure differ: 27 a Marathi surcharge, 33 LBET by language, TMC and CESS.
// '19990101' is the procedure's own mark for a rate without an end date.
const LOAD_SQL = `
IF NOT EXISTS (SELECT 1 FROM dbo.SequelizeMeta WHERE name = :migration)
  THROW 50001, 'Run npm run db:migrate first: this database has no tax table of ours.', 1;
IF NOT EXISTS (SELECT 1 FROM Master.State WHERE GSTStateCode IS NOT NULL)
  THROW 50002, 'Run npm run db:seed first: there are no states with a GST code.', 1;
INSERT INTO dbo.State_Tax_Master
  (ID, State_Code, State_Name, Price_From, Price_To, CGST, CGST_TYPE, SGST, SGST_TYPE, SC_Nett, SC_TYPE,
   REBATE_ON_SGST, REBATE_TYPE, Marathi_SC_Nett, Marathi_SC_TYPE, LBET_OT, LBET_OT_TYPE, LBET_EN, LBET_EN_TYPE,
   LBET_TM, LBET_TM_TYPE, TMC, TMC_TYPE, CESS, CESS_TYPE, Effective_DateFrom, Effective_DateTo)
OUTPUT inserted.ID
SELECT 800000 + ROW_NUMBER() OVER (ORDER BY s.Code, b.PriceFrom), s.Code, 'MADE UP', b.PriceFrom, b.PriceTo,
       b.Gst, 'P', b.Gst, 'P', 1.50, 'F', -b.Gst, 'P', IIF(s.Code = '27', 0.75, 1.50), 'F',
       IIF(s.Code = '33', 10, 0), 'P', IIF(s.Code = '33', 20, 0), 'P', IIF(s.Code = '33', 5, 0), 'P',
       IIF(s.Code = '33', 1, 0), 'F', IIF(s.Code = '33', 1, 0), 'F', '20200101', '19990101'
  FROM (SELECT DISTINCT GSTStateCode AS Code FROM Master.State WHERE GSTStateCode IS NOT NULL) s
 CROSS JOIN (VALUES (0, 100, 3), (100.01, 999999.99, 7)) b (PriceFrom, PriceTo, Gst)
 WHERE NOT EXISTS (SELECT 1 FROM dbo.State_Tax_Master WITH (TABLOCKX, HOLDLOCK));`;

/** @returns {Promise<number>} rates added; 0 when the table already had some */
async function loadTestTaxRates(sequelize) {
  const [rows] = await sequelize.query(LOAD_SQL, { replacements: { migration: MIGRATION } });
  return rows.length;
}

async function main() {
  const root = path.resolve(__dirname, '..', '..');
  loadDotEnv(path.join(root, 'packages', 'db', '.env'));
  loadDotEnv(path.join(root, 'services', 'backoffice', '.env'));
  const problems = testTaxRatesProblems(process.env);
  if (problems.length) throw new Error(`refused\n- ${problems.join('\n- ')}`);
  const { DB_MIGRATION_USER: user, DB_MIGRATION_PASSWORD: password } = process.env;
  if (!user || !password) throw new Error('DB_MIGRATION_USER / DB_MIGRATION_PASSWORD are not set');
  const sequelize = createSequelize(loadEnv([parts.db]), { user, password });
  try {
    const added = await loadTestTaxRates(sequelize);
    console.log(
      added
        ? `Added ${added} made-up tax rates (State_Name 'MADE UP').`
        : 'dbo.State_Tax_Master already has rates: nothing changed.',
    );
  } finally {
    await sequelize.close();
  }
}

if (require.main === module)
  main().catch((err) => {
    console.error(`load-test-tax-rates: ${err.message}`);
    process.exit(1);
  });

module.exports = { loadTestTaxRates };
