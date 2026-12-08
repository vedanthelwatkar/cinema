'use strict';
// Pre-Week 4 review follow-ups:
// - R22: IX_Brand_TenantId_CompanyId duplicates the leading columns of
//   UQ_Brand_TenantId_CompanyId_Id, which serves every lookup it did. Dropped.
// - R26: the Tenant colour rules compared under the database collation, where a range such as
//   [A-F] also admits accented letters. Re-created with a binary collation, like Brand's. Both
//   cases stay allowed. A row the stricter rule would refuse (an accented "hex" colour) stops the
//   migration before anything is dropped, so Tenant is never left without its rules.
const { run, scalar, createIndex, indexExists } = require('../src/migrationHelpers');

const definitionOf = (qi, name) =>
  scalar(qi, 'SELECT definition FROM sys.check_constraints WHERE name = :name', { name });

const BAD_COLOURS = `SELECT COUNT(*) FROM dbo.Tenant
  WHERE (PrimaryColor IS NOT NULL AND PrimaryColor NOT LIKE '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]' COLLATE Latin1_General_BIN2)
     OR (SecondaryColor IS NOT NULL AND SecondaryColor NOT LIKE '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]' COLLATE Latin1_General_BIN2)`;

async function rebinary(qi, name, dropSql, addSql) {
  const def = await definitionOf(qi, name);
  if (def && /Latin1_General_BIN2/i.test(def)) return;
  if (def) await run(qi, dropSql);
  await run(qi, addSql);
}

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (await indexExists(qi, 'dbo.Brand', 'IX_Brand_TenantId_CompanyId'))
      await run(qi, 'DROP INDEX IX_Brand_TenantId_CompanyId ON dbo.Brand;');
    const bad = Number(await scalar(qi, BAD_COLOURS));
    if (bad > 0)
      throw new Error(
        `${bad} Tenant row(s) hold a colour that is not #RRGGBB in plain hex; fix them, then re-run.`,
      );
    await rebinary(
      qi,
      'CK_Tenant_PrimaryColor',
      'ALTER TABLE dbo.Tenant DROP CONSTRAINT CK_Tenant_PrimaryColor;',
      "ALTER TABLE dbo.Tenant ADD CONSTRAINT CK_Tenant_PrimaryColor CHECK (PrimaryColor IS NULL OR PrimaryColor LIKE '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]' COLLATE Latin1_General_BIN2);",
    );
    await rebinary(
      qi,
      'CK_Tenant_SecondaryColor',
      'ALTER TABLE dbo.Tenant DROP CONSTRAINT CK_Tenant_SecondaryColor;',
      "ALTER TABLE dbo.Tenant ADD CONSTRAINT CK_Tenant_SecondaryColor CHECK (SecondaryColor IS NULL OR SecondaryColor LIKE '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]' COLLATE Latin1_General_BIN2);",
    );
  },

  async down(queryInterface) {
    // Indexes and rules only, nothing that holds data: put the index back, keep the stricter rules.
    await createIndex(
      queryInterface,
      'dbo.Brand',
      'IX_Brand_TenantId_CompanyId',
      'CREATE INDEX IX_Brand_TenantId_CompanyId ON dbo.Brand (TenantId, CompanyId);',
    );
  },
};
