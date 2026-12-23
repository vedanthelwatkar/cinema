'use strict';
// N12: an area's name is unique per city, not per company: "MG Road" exists in many cities. Areas
// without a city share one name space (a unique index treats NULLs as equal). The new index is
// created before the old constraint goes, so names are never unprotected.
const { createIndex, indexExists, run } = require('../src/migrationHelpers');

const OLD = 'UQ_Area_TenantId_Name';
const NEW = 'UQ_Area_TenantId_CityId_Name';
// (TenantId, CityId) is the start of the new index, so the old lookup index has no use left.
const PREFIX = 'IX_Area_TenantId_CityId';

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      'dbo.Area',
      NEW,
      'CREATE UNIQUE INDEX UQ_Area_TenantId_CityId_Name ON dbo.Area (TenantId, CityId, Name);',
    );
    if (await indexExists(queryInterface, 'dbo.Area', OLD))
      await run(queryInterface, 'ALTER TABLE dbo.Area DROP CONSTRAINT UQ_Area_TenantId_Name;');
    if (await indexExists(queryInterface, 'dbo.Area', PREFIX))
      await run(queryInterface, 'DROP INDEX IX_Area_TenantId_CityId ON dbo.Area;');
  },

  // Fails, changing nothing, once two cities use the same name: the data is right, the old rule isn't.
  async down(queryInterface) {
    if (!(await indexExists(queryInterface, 'dbo.Area', OLD)))
      await run(
        queryInterface,
        'ALTER TABLE dbo.Area ADD CONSTRAINT UQ_Area_TenantId_Name UNIQUE (TenantId, Name);',
      );
    await createIndex(
      queryInterface,
      'dbo.Area',
      PREFIX,
      'CREATE INDEX IX_Area_TenantId_CityId ON dbo.Area (TenantId, CityId);',
    );
    if (await indexExists(queryInterface, 'dbo.Area', NEW))
      await run(queryInterface, 'DROP INDEX UQ_Area_TenantId_CityId_Name ON dbo.Area;');
  },
};
