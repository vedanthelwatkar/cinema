'use strict';
// A company can have several GSTINs in one state (Q45, D144). One of the active ones is the main GSTIN: the seller on
// a booking unless the cinema has chosen another. The filtered unique index allows one active main GSTIN per company
// and state, so the join of the confirm never finds two.
const { columnExists, createIndex, objectExists, run, runBypassed } = require('../src/migrationHelpers');

const TABLE = 'dbo.CompanyGst';
const ONE_PER_STATE = 'dbo.UQ_CompanyGst_TenantId_CompanyId_StateId';

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    if (!(await columnExists(qi, TABLE, 'IsMain')))
      await run(
        qi,
        'ALTER TABLE dbo.CompanyGst ADD IsMain BIT NOT NULL CONSTRAINT DF_CompanyGst_IsMain DEFAULT 0;',
      );
    // Both before the old rule goes, so the table is never without a rule or without an index for the company's rows.
    await createIndex(
      qi,
      TABLE,
      'UQ_CompanyGst_TenantId_CompanyId_StateId_Main',
      'CREATE UNIQUE INDEX UQ_CompanyGst_TenantId_CompanyId_StateId_Main ON dbo.CompanyGst (TenantId, CompanyId, StateId) INCLUDE (Gstin) WHERE IsMain = 1 AND IsActive = 1;',
    );
    await createIndex(
      qi,
      TABLE,
      'IX_CompanyGst_TenantId_CompanyId',
      'CREATE INDEX IX_CompanyGst_TenantId_CompanyId ON dbo.CompanyGst (TenantId, CompanyId);',
    );

    // While the old rule stands there is at most one GSTIN per state, so every active one is the main one. In one
    // transaction with dropping the rule: a later run must not touch what people have chosen since.
    if (await objectExists(qi, ONE_PER_STATE))
      await runBypassed(
        qi,
        `UPDATE dbo.CompanyGst SET IsMain = 1 WHERE IsActive = 1 AND IsMain = 0;
  ALTER TABLE dbo.CompanyGst DROP CONSTRAINT UQ_CompanyGst_TenantId_CompanyId_StateId;`,
      );
  },

  async down() {
    throw new Error(
      '202612301400-two-gstins: down() refuses to drop dbo.CompanyGst.IsMain, and a company may have two GSTINs in a state by now',
    );
  },
};
