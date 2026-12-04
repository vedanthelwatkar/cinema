'use strict';
// RCSI + snapshot isolation (docs/database.md → Database-level settings).
// WITH NO_WAIT: fails fast with a clear error instead of hanging if other sessions are
// connected — run migrations while the services are stopped.
const { run } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await run(
      queryInterface,
      `IF EXISTS (SELECT 1 FROM sys.databases WHERE name = DB_NAME() AND is_read_committed_snapshot_on = 0)
         ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON WITH NO_WAIT;`,
    );
    await run(
      queryInterface,
      `IF EXISTS (SELECT 1 FROM sys.databases WHERE name = DB_NAME() AND snapshot_isolation_state = 0)
         ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;`,
    );
  },

  async down() {
    // Turning RCSI off would change locking behaviour under a running system; never automated.
    throw new Error('db-settings down() is intentionally not supported');
  },
};
