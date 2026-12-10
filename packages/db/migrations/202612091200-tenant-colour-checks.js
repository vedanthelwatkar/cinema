'use strict';
// A1 / A4.4: 202612091100-review-cleanup checked for bad Tenant colours without the RLS Bypass
// key (so the count was always 0) and dropped and re-added each rule as separate statements. A
// database where the ADD failed is left with no colour rule, and every re-run of that migration
// fails the same way. Merged migrations are never edited, so this one makes sure both rules exist
// with the binary collation: the bad-row check runs under Bypass and the DROP and ADD share one
// transaction (replaceCheck), so a failure leaves the old rule in place.
const { scalar, replaceCheck } = require('../src/migrationHelpers');

const HEX =
  "'#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]' COLLATE Latin1_General_BIN2";
const RULES = [
  { name: 'CK_Tenant_PrimaryColor', column: 'PrimaryColor' },
  { name: 'CK_Tenant_SecondaryColor', column: 'SecondaryColor' },
];

const definitionOf = (qi, name) =>
  scalar(qi, 'SELECT definition FROM sys.check_constraints WHERE name = :name', { name });

module.exports = {
  async up(queryInterface) {
    for (const { name, column } of RULES) {
      const def = await definitionOf(queryInterface, name);
      if (def && /Latin1_General_BIN2/i.test(def)) continue;
      await replaceCheck(queryInterface, {
        table: 'dbo.Tenant',
        name,
        check: `(${column} IS NULL OR ${column} LIKE ${HEX})`,
        badWhere: `${column} IS NOT NULL AND ${column} NOT LIKE ${HEX}`,
      });
    }
  },

  async down() {
    // Rules only: keep them.
  },
};
