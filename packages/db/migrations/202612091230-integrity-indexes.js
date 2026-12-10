'use strict';
// Constraints and indexes from the Weeks 1-3 audit. Every step is guarded, and every constraint
// that existing rows could break is preceded by a count under Bypass with a clear message.
// - A36: at most one open-ended published TaxPolicy per scope, one open-ended ShowTaxRule per
//   cinema, one primary TenantDomain per tenant (filtered unique indexes).
// - A41 / A5 / R16: token rows carry TenantId NULL for platform users, and a composite FK skips
//   its check when any column is NULL, so a NULL-tenant token could point at a tenant user.
//   TenantKey = ISNULL(TenantId, 0) (persisted) on User and both token tables, and FKs on
//   (TenantKey, UserId) and (TenantKey, ReplacedById) make the token's tenant equal its user's
//   (and its successor's) in every case.
// - A4.14: a Cinema's or Company's city must be in its state (composite FK to City (StateId, Id));
//   a company city needs its state.
// - A51: filtered indexes for live tokens, open reset links, active seat blocks; User list by
//   status and name.
const {
  createIndex,
  columnExists,
  run,
  addCheckedConstraint,
  addConstraint,
} = require('../src/migrationHelpers');

const INDEXES = [
  [
    'dbo.TaxPolicy',
    'UQ_TaxPolicy_TenantId_Scope_StateId_Open',
    "CREATE UNIQUE INDEX UQ_TaxPolicy_TenantId_Scope_StateId_Open ON dbo.TaxPolicy (TenantId, Scope, StateId) WHERE Status = 'PUBLISHED' AND EffectiveToUtc IS NULL;",
  ],
  [
    'dbo.ShowTaxRule',
    'UQ_ShowTaxRule_TenantId_CinemaId_Open',
    'CREATE UNIQUE INDEX UQ_ShowTaxRule_TenantId_CinemaId_Open ON dbo.ShowTaxRule (TenantId, CinemaId) WHERE EffectiveToUtc IS NULL;',
  ],
  [
    'dbo.TenantDomain',
    'UQ_TenantDomain_TenantId_Primary',
    'CREATE UNIQUE INDEX UQ_TenantDomain_TenantId_Primary ON dbo.TenantDomain (TenantId) WHERE IsPrimary = 1;',
  ],
  [
    'dbo.RefreshToken',
    'IX_RefreshToken_FamilyId_Live',
    'CREATE INDEX IX_RefreshToken_FamilyId_Live ON dbo.RefreshToken (FamilyId) INCLUDE (TenantId) WHERE RevokedAtUtc IS NULL;',
  ],
  [
    'dbo.RefreshToken',
    'IX_RefreshToken_UserId_Live',
    'CREATE INDEX IX_RefreshToken_UserId_Live ON dbo.RefreshToken (UserId) INCLUDE (TenantId) WHERE RevokedAtUtc IS NULL;',
  ],
  [
    'dbo.RefreshToken',
    'IX_RefreshToken_ExpiresAtUtc',
    'CREATE INDEX IX_RefreshToken_ExpiresAtUtc ON dbo.RefreshToken (ExpiresAtUtc);',
  ],
  [
    'dbo.PasswordResetToken',
    'IX_PasswordResetToken_UserId_CreatedAtUtc_Open',
    'CREATE INDEX IX_PasswordResetToken_UserId_CreatedAtUtc_Open ON dbo.PasswordResetToken (UserId, CreatedAtUtc DESC) INCLUDE (TenantId) WHERE UsedAtUtc IS NULL;',
  ],
  [
    'dbo.SeatBlock',
    'IX_SeatBlock_TenantId_ScreenId_SeatId_Active',
    'CREATE INDEX IX_SeatBlock_TenantId_ScreenId_SeatId_Active ON dbo.SeatBlock (TenantId, ScreenId, SeatId) INCLUDE (FromUtc, ToUtc) WHERE ReleasedAtUtc IS NULL;',
  ],
  [
    'dbo.User',
    'IX_User_TenantId_Status_Name',
    'CREATE INDEX IX_User_TenantId_Status_Name ON dbo.[User] (TenantId, Status, Name);',
  ],
];

async function tenantKey(qi, table, quoted) {
  if (!(await columnExists(qi, table, 'TenantKey')))
    await run(qi, `ALTER TABLE ${quoted} ADD TenantKey AS ISNULL(TenantId, 0) PERSISTED;`);
}

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    for (const [table, name, sql] of INDEXES) await createIndex(qi, table, name, sql);

    // A41 / A5 / R16
    await tenantKey(qi, 'dbo.User', 'dbo.[User]');
    await tenantKey(qi, 'dbo.RefreshToken', 'dbo.RefreshToken');
    await tenantKey(qi, 'dbo.PasswordResetToken', 'dbo.PasswordResetToken');
    await addConstraint(
      qi,
      'UQ_User_TenantKey_Id',
      'ALTER TABLE dbo.[User] ADD CONSTRAINT UQ_User_TenantKey_Id UNIQUE (TenantKey, Id);',
    );
    await addConstraint(
      qi,
      'UQ_RefreshToken_TenantKey_Id',
      'ALTER TABLE dbo.RefreshToken ADD CONSTRAINT UQ_RefreshToken_TenantKey_Id UNIQUE (TenantKey, Id);',
    );
    await addCheckedConstraint(qi, {
      table: 'dbo.RefreshToken',
      name: 'FK_RefreshToken_UserTenantKey',
      badWhere:
        'NOT EXISTS (SELECT 1 FROM dbo.[User] u WHERE u.Id = dbo.RefreshToken.UserId AND u.TenantKey = dbo.RefreshToken.TenantKey)',
      sql: 'ALTER TABLE dbo.RefreshToken ADD CONSTRAINT FK_RefreshToken_UserTenantKey FOREIGN KEY (TenantKey, UserId) REFERENCES dbo.[User] (TenantKey, Id);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.RefreshToken',
      name: 'FK_RefreshToken_ReplacedByTenantKey',
      badWhere:
        'ReplacedById IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.RefreshToken n WHERE n.Id = dbo.RefreshToken.ReplacedById AND n.TenantKey = dbo.RefreshToken.TenantKey)',
      sql: 'ALTER TABLE dbo.RefreshToken ADD CONSTRAINT FK_RefreshToken_ReplacedByTenantKey FOREIGN KEY (TenantKey, ReplacedById) REFERENCES dbo.RefreshToken (TenantKey, Id);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.PasswordResetToken',
      name: 'FK_PasswordResetToken_UserTenantKey',
      badWhere:
        'NOT EXISTS (SELECT 1 FROM dbo.[User] u WHERE u.Id = dbo.PasswordResetToken.UserId AND u.TenantKey = dbo.PasswordResetToken.TenantKey)',
      sql: 'ALTER TABLE dbo.PasswordResetToken ADD CONSTRAINT FK_PasswordResetToken_UserTenantKey FOREIGN KEY (TenantKey, UserId) REFERENCES dbo.[User] (TenantKey, Id);',
    });

    // A4.14
    await addConstraint(
      qi,
      'UQ_City_StateId_Id',
      'ALTER TABLE dbo.City ADD CONSTRAINT UQ_City_StateId_Id UNIQUE (StateId, Id);',
    );
    await addCheckedConstraint(qi, {
      table: 'dbo.Cinema',
      name: 'FK_Cinema_StateCity',
      badWhere:
        'NOT EXISTS (SELECT 1 FROM dbo.City c WHERE c.Id = dbo.Cinema.CityId AND c.StateId = dbo.Cinema.StateId)',
      sql: 'ALTER TABLE dbo.Cinema ADD CONSTRAINT FK_Cinema_StateCity FOREIGN KEY (StateId, CityId) REFERENCES dbo.City (StateId, Id);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.Company',
      name: 'CK_Company_RegCityState',
      badWhere: 'RegCityId IS NOT NULL AND RegStateId IS NULL',
      sql: 'ALTER TABLE dbo.Company ADD CONSTRAINT CK_Company_RegCityState CHECK (RegCityId IS NULL OR RegStateId IS NOT NULL);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.Company',
      name: 'FK_Company_RegStateCity',
      badWhere:
        'RegCityId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.City c WHERE c.Id = dbo.Company.RegCityId AND c.StateId = dbo.Company.RegStateId)',
      sql: 'ALTER TABLE dbo.Company ADD CONSTRAINT FK_Company_RegStateCity FOREIGN KEY (RegStateId, RegCityId) REFERENCES dbo.City (StateId, Id);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.Company',
      name: 'CK_Company_CommCityState',
      badWhere: 'CommCityId IS NOT NULL AND CommStateId IS NULL',
      sql: 'ALTER TABLE dbo.Company ADD CONSTRAINT CK_Company_CommCityState CHECK (CommCityId IS NULL OR CommStateId IS NOT NULL);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.Company',
      name: 'FK_Company_CommStateCity',
      badWhere:
        'CommCityId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.City c WHERE c.Id = dbo.Company.CommCityId AND c.StateId = dbo.Company.CommStateId)',
      sql: 'ALTER TABLE dbo.Company ADD CONSTRAINT FK_Company_CommStateCity FOREIGN KEY (CommStateId, CommCityId) REFERENCES dbo.City (StateId, Id);',
    });
  },

  async down() {
    // Indexes, keys and computed columns only: nothing that holds data. Leave them in place.
  },
};
