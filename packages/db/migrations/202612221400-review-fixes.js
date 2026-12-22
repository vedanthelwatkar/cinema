'use strict';
// Review fixes (D87):
// - User.EditVersion: the API's rowVersion for staff users. ROWVERSION also moves on every login
//   attempt, which made open edit forms stale. NOT NULL with a constant default: metadata only on
//   Enterprise / Developer; Standard rewrites the (small, staff only) table under a lock.
// - Indexes on the stored-file columns the file cleanup looks up with HOLDLOCK (files.js): without
//   them it locks the tenant's whole table while files are deleted. Not filtered: the paths are
//   VARCHAR and Sequelize sends NVARCHAR, and a converted column may not match an index filter.
// - RefreshToken: two indexes no query uses, and three foreign keys that the TenantKey foreign
//   keys already imply. Every login and refresh maintained them.
const { columnExists, createIndex, indexExists, objectExists, run } = require('../src/migrationHelpers');

const FILE_INDEXES = [
  [
    'dbo.Company',
    'IX_Company_TenantId_LogoPath',
    'CREATE INDEX IX_Company_TenantId_LogoPath ON dbo.Company (TenantId, LogoPath);',
  ],
  [
    'dbo.Brand',
    'IX_Brand_TenantId_LogoPath',
    'CREATE INDEX IX_Brand_TenantId_LogoPath ON dbo.Brand (TenantId, LogoPath);',
  ],
  [
    'dbo.Person',
    'IX_Person_TenantId_PhotoPath',
    'CREATE INDEX IX_Person_TenantId_PhotoPath ON dbo.Person (TenantId, PhotoPath);',
  ],
  [
    'dbo.MovieMedia',
    'IX_MovieMedia_TenantId_FilePath',
    'CREATE INDEX IX_MovieMedia_TenantId_FilePath ON dbo.MovieMedia (TenantId, FilePath);',
  ],
];

const UNUSED_INDEXES = {
  IX_RefreshToken_UserId: 'DROP INDEX IX_RefreshToken_UserId ON dbo.RefreshToken;',
  IX_RefreshToken_TenantId_UserId: 'DROP INDEX IX_RefreshToken_TenantId_UserId ON dbo.RefreshToken;',
};

// Each is dropped only while the wider key that implies it exists.
const IMPLIED_FKS = [
  [
    'FK_RefreshToken_User',
    'FK_RefreshToken_UserTenantKey',
    'ALTER TABLE dbo.RefreshToken DROP CONSTRAINT FK_RefreshToken_User;',
  ],
  [
    'FK_RefreshToken_TenantUser',
    'FK_RefreshToken_UserTenantKey',
    'ALTER TABLE dbo.RefreshToken DROP CONSTRAINT FK_RefreshToken_TenantUser;',
  ],
  [
    'FK_RefreshToken_ReplacedBy',
    'FK_RefreshToken_ReplacedByTenantKey',
    'ALTER TABLE dbo.RefreshToken DROP CONSTRAINT FK_RefreshToken_ReplacedBy;',
  ],
];

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (!(await columnExists(qi, 'dbo.User', 'EditVersion')))
      await run(
        qi,
        'ALTER TABLE dbo.[User] ADD EditVersion BIGINT NOT NULL CONSTRAINT DF_User_EditVersion DEFAULT 0;',
      );
    for (const [table, index, ddl] of FILE_INDEXES) await createIndex(qi, table, index, ddl);
    for (const [index, ddl] of Object.entries(UNUSED_INDEXES))
      if (await indexExists(qi, 'dbo.RefreshToken', index)) await run(qi, ddl);
    for (const [fk, impliedBy, ddl] of IMPLIED_FKS)
      if ((await objectExists(qi, fk)) && (await objectExists(qi, impliedBy))) await run(qi, ddl);
  },

  async down() {
    throw new Error(
      '202612221400-review-fixes: down() refuses to drop User.EditVersion (open edits depend on it)',
    );
  },
};
