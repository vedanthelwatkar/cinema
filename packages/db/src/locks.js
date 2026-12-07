'use strict';
// Locking reads for "parent must be active / child must not exist" checks (docs/database.md →
// Querying rules). The database runs READ_COMMITTED_SNAPSHOT, so a plain SELECT reads a
// snapshot and takes no locks: "deactivate parent" and "create a child that references it" can
// then both commit. The pattern:
//
//   writer of a child:   read the TENANT-scoped parent with LOCK.HOLD (shared lock held to
//                        commit; waits for, and then sees, a committed deactivation).
//   deactivator/locker:  compare-and-set UPDATE the parent FIRST (takes the X lock, so new
//                        HOLD readers wait), THEN look for children with LOCK.COMMITTED (reads
//                        committed rows, waiting for in-flight writers) and throw on a hit so
//                        the transaction rolls back.
//
// Use as a find option: Model.findOne({ where, attributes, ...LOCK.HOLD }).
// Sequelize's MSSQL generator only emits hints it knows; HOLDLOCK and READCOMMITTEDLOCK are
// valid SQL Server table hints it doesn't list, so they are registered here once.
const { TableHints } = require('sequelize');

TableHints.HOLDLOCK = 'HOLDLOCK';
TableHints.READCOMMITTEDLOCK = 'READCOMMITTEDLOCK';

const LOCK = Object.freeze({
  /** Shared lock held to commit (SERIALIZABLE for this table): for refs a write depends on. */
  HOLD: Object.freeze({ tableHint: 'HOLDLOCK' }),
  /** Locking read-committed (no snapshot): for "is anything still using this?" after the CAS. */
  COMMITTED: Object.freeze({ tableHint: 'READCOMMITTEDLOCK' }),
  /**
   * Update lock held to commit: a mutex row. Two writers that both take it run one after the
   * other (e.g. the tenant_admin role row serialises "last active admin" checks).
   */
  UPDATE: Object.freeze({ tableHint: 'UPDLOCK' }),
});

module.exports = { LOCK };
