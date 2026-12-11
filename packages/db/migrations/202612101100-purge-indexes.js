'use strict';
// Retention purges (A5.7, A59): the booking worker deletes expired IdempotencyKey, RefreshToken
// and PasswordResetToken rows and old SENT/FAILED EmailOutbox rows in batches of 5000
// (services/booking/src/jobs/purge.js). Each batch must be an index range, never a scan:
// - IdempotencyKey and RefreshToken already have an ExpiresAtUtc index.
// - PasswordResetToken gets one on ExpiresAtUtc.
// - EmailOutbox gets one on UpdatedAtUtc, filtered to finished rows (PENDING is never purged).
// A5.7: IdempotencyKey takes an insert on every idempotent write, all at the right-hand end of
// its identity PK and its ExpiresAtUtc index (last-page latch contention under load).
// OPTIMIZE_FOR_SEQUENTIAL_KEY (SQL Server 2019+) paces those inserts. It is a metadata change.
// Indexes only: no data is touched, so down() may drop them.
const { createIndex, indexExists, run, scalar } = require('../src/migrationHelpers');

const INDEXES = [
  [
    'dbo.PasswordResetToken',
    'IX_PasswordResetToken_ExpiresAtUtc',
    'CREATE INDEX IX_PasswordResetToken_ExpiresAtUtc ON dbo.PasswordResetToken (ExpiresAtUtc);',
  ],
  [
    'dbo.EmailOutbox',
    'IX_EmailOutbox_UpdatedAtUtc_Done',
    "CREATE INDEX IX_EmailOutbox_UpdatedAtUtc_Done ON dbo.EmailOutbox (UpdatedAtUtc) WHERE Status IN ('SENT', 'FAILED');",
  ],
];

const SEQUENTIAL = [
  {
    index: 'PK_IdempotencyKey',
    on: 'ALTER INDEX PK_IdempotencyKey ON dbo.IdempotencyKey SET (OPTIMIZE_FOR_SEQUENTIAL_KEY = ON);',
    off: 'ALTER INDEX PK_IdempotencyKey ON dbo.IdempotencyKey SET (OPTIMIZE_FOR_SEQUENTIAL_KEY = OFF);',
  },
  {
    index: 'IX_IdempotencyKey_ExpiresAtUtc',
    on: 'ALTER INDEX IX_IdempotencyKey_ExpiresAtUtc ON dbo.IdempotencyKey SET (OPTIMIZE_FOR_SEQUENTIAL_KEY = ON);',
    off: 'ALTER INDEX IX_IdempotencyKey_ExpiresAtUtc ON dbo.IdempotencyKey SET (OPTIMIZE_FOR_SEQUENTIAL_KEY = OFF);',
  },
];

const DROPS = {
  IX_PasswordResetToken_ExpiresAtUtc:
    'DROP INDEX IX_PasswordResetToken_ExpiresAtUtc ON dbo.PasswordResetToken;',
  IX_EmailOutbox_UpdatedAtUtc_Done: 'DROP INDEX IX_EmailOutbox_UpdatedAtUtc_Done ON dbo.EmailOutbox;',
};

const sequentialOn = (qi, index) =>
  scalar(
    qi,
    "SELECT CAST(optimize_for_sequential_key AS INT) AS e FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.IdempotencyKey') AND name = :index",
    { index },
  );

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    for (const [table, index, ddl] of INDEXES) await createIndex(qi, table, index, ddl);
    for (const { index, on } of SEQUENTIAL) if ((await sequentialOn(qi, index)) === 0) await run(qi, on);
  },

  async down(queryInterface) {
    const qi = queryInterface;
    for (const { index, off } of SEQUENTIAL) if ((await sequentialOn(qi, index)) === 1) await run(qi, off);
    for (const [table, index] of INDEXES)
      if (await indexExists(qi, table, index)) await run(qi, DROPS[index]);
  },
};
