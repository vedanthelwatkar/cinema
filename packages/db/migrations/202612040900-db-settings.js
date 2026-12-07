'use strict';
// RCSI + snapshot isolation (docs/database.md → Database-level settings, D43).
//
// Switching READ_COMMITTED_SNAPSHOT needs every other session to leave the database. Neither
// WITH NO_WAIT nor SET LOCK_TIMEOUT bounds that wait: measured on SQL Server 2022, the ALTER
// blocks until the client gives up, whether the other session is idle or mid-transaction.
// ROLLBACK IMMEDIATE would kill other people's sessions on the client's server, so instead each
// ALTER runs on an exclusively held pooled connection with a short client-side timeout; on
// timeout the state is re-read (a cancelled ALTER can still have completed) and, if the option
// is still off, the migration stops with an operator message and changes nothing.
//
// Assumptions: this runs outside a transaction, and the Sequelize instance has been used
// sequentially up to here (sequelize-cli and migrateAll both do), so the pool holds one idle
// connection, the one used below. Extra idle pooled connections would count as other sessions.
const { scalar } = require('../src/migrationHelpers');

const WAIT_MS = 5000;
const STATE_SQL = `SELECT CASE WHEN d.database_id IS NULL THEN NULL
                               ELSE CONCAT(CAST(d.is_read_committed_snapshot_on AS INT), ',', d.snapshot_isolation_state) END AS s
                     FROM (SELECT DB_ID() AS id) x
                     LEFT JOIN sys.databases d ON d.database_id = x.id`;

async function readState(qi) {
  const s = await scalar(qi, STATE_SQL);
  if (s === null || s === undefined)
    throw new Error('db-settings: cannot read this database row from sys.databases');
  const [rcsi, snap] = s.split(',').map(Number);
  return { rcsiOn: rcsi === 1, snapshotOn: snap === 1 };
}

/** Runs static SQL on one pooled connection with a per-request timeout (tedious Request). */
async function runWithin(qi, sql, ms) {
  const cm = qi.sequelize.connectionManager;
  const conn = await cm.getConnection({ type: 'write' });
  try {
    await new Promise((resolve, reject) => {
      const request = new cm.lib.Request(sql, (err) => (err ? reject(err) : resolve()));
      request.setTimeout(ms);
      conn.execSql(request);
    });
  } finally {
    cm.releaseConnection(conn);
  }
}

// Client timeout, or SQL Server's own "couldn't get exclusive access / NO_WAIT" errors.
const isBlocked = (err) => err.code === 'ETIMEOUT' || [5061, 5069, 5070].includes(err.number);

/** Switches one option on within WAIT_MS; `blockedBy` names what the operator must close. */
async function switchOn(qi, { sql, isOn, label, blockedBy }) {
  if (isOn(await readState(qi))) return;
  try {
    await runWithin(qi, sql, WAIT_MS);
  } catch (err) {
    if (!isBlocked(err)) throw err; // permission, connection or syntax errors pass through unchanged
    let state;
    try {
      state = await readState(qi);
    } catch (recheck) {
      recheck.cause = err;
      throw recheck;
    }
    if (isOn(state)) return; // the cancel raced the switch; it is on
    const e = new Error(
      `Could not switch on ${label} within ${WAIT_MS / 1000}s: ${blockedBy}. Stop the services ` +
        'and close every other connection to this database (SSMS, sqlcmd, reporting tools), then ' +
        'run db:migrate again. Nothing was changed. (See docs/database.md → Database-level settings.)',
    );
    e.cause = err;
    throw e;
  }
}

module.exports = {
  async up(queryInterface) {
    await switchOn(queryInterface, {
      sql: 'ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON WITH NO_WAIT;',
      isOn: (s) => s.rcsiOn,
      label: 'READ_COMMITTED_SNAPSHOT',
      blockedBy: 'other sessions are connected to this database',
    });
    // Waits only for open transactions (idle sessions don't block it). `snapshotOn` is state 1
    // exactly, so an in-between state left by an interrupted run is retried.
    await switchOn(queryInterface, {
      sql: 'ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;',
      isOn: (s) => s.snapshotOn,
      label: 'ALLOW_SNAPSHOT_ISOLATION',
      blockedBy: 'other sessions have open transactions in this database',
    });
  },

  async down() {
    // Turning RCSI off would change locking behaviour under a running system; never automated.
    throw new Error('db-settings down() is intentionally not supported');
  },
};
