'use strict';
// The last future show of each layout version (layoutVersions.js, screenLayouts.service.js) is found without
// reading the version's past shows. Replaces IX_Show_TenantId_ScreenLayoutId, which has the same first columns.
const { createIndex, run } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      'dbo.Show',
      'IX_Show_TenantId_ScreenLayoutId_EndsAtUtc',
      'CREATE INDEX IX_Show_TenantId_ScreenLayoutId_EndsAtUtc ON dbo.Show (TenantId, ScreenLayoutId, EndsAtUtc) INCLUDE (Status, BusinessDate);',
    );
    await run(queryInterface, 'DROP INDEX IF EXISTS IX_Show_TenantId_ScreenLayoutId ON dbo.Show;');
  },

  async down() {
    throw new Error('202612301030-show-layout-index: down() is not needed; the index holds no data');
  },
};
