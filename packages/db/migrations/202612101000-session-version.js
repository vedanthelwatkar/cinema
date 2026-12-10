'use strict';
// Session revocation without clocks (A6, A2.9, A8):
// - User.TokenVersion: carried in every access token (claim `ver`) and compared on each request's
//   principal reload. Logout, refresh-token reuse, email change, deactivation and password reset
//   bump it, so every access token already issued stops working at once. Replaces comparing the
//   token's iat (Node clock) with PasswordChangedAtUtc (SQL Server clock).
// - RefreshToken.FamilyExpiresAtUtc (A2.8): set at login and copied on every rotation; a family
//   never outlives it. NULL on rows from before this migration: their rotation caps the family at
//   REFRESH_FAMILY_MAX_AGE after the presented token was created.
// Adding a column with a constant default is a metadata-only change: no rows are rewritten.
const { run, columnExists } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (!(await columnExists(qi, 'dbo.User', 'TokenVersion')))
      await run(
        qi,
        'ALTER TABLE dbo.[User] ADD TokenVersion INT NOT NULL CONSTRAINT DF_User_TokenVersion DEFAULT 0;',
      );
    if (!(await columnExists(qi, 'dbo.RefreshToken', 'FamilyExpiresAtUtc')))
      await run(qi, 'ALTER TABLE dbo.RefreshToken ADD FamilyExpiresAtUtc DATETIME2(3) NULL;');
  },

  async down() {
    // Dropping TokenVersion would revive every revoked access token until it expires.
    throw new Error('202612101000-session-version: down() refuses to drop TokenVersion / FamilyExpiresAtUtc');
  },
};
