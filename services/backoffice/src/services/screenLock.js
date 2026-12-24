'use strict';
// One lock per screen (D91, docs/backoffice.md → One lock per screen). Everything that depends on a
// screen's shows, seats or blocks takes it, before any other lock, inside withTransaction; it is released
// with the transaction. App locks are shared by the whole database and RLS doesn't cover them, so:
//   1. find the screen with a plain scoped read first (404 when it isn't the caller's),
//   2. take the lock,
//   3. read again everything the decision depends on.
// The customer paths (hold, confirm, cancel a booking) never take it.
const { getSequelize, QueryTypes } = require('@cbp/db');
const { ServiceBusyError } = require('@cbp/common/errors');

const LOCK_TIMEOUT_MS = 5000;

// Ascending screen id, whatever order the caller has them in: two callers can't deadlock.
const LOCK_SCREENS_SQL = `DECLARE @r INT = 0, @id INT, @name NVARCHAR(255);
DECLARE @ids TABLE (Id INT NOT NULL PRIMARY KEY);
INSERT INTO @ids (Id) SELECT DISTINCT CAST([value] AS INT) FROM OPENJSON(:screenIds);
SELECT @id = MIN(Id) FROM @ids;
WHILE @id IS NOT NULL AND @r >= 0
BEGIN
  SET @name = CONCAT(N'screen:', :tenantId, N':', @id);
  EXEC @r = sp_getapplock @Resource = @name, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = :timeoutMs;
  SELECT @id = MIN(Id) FROM @ids WHERE Id > @id;
END
SELECT @r AS locked;`;

/** @param {number[]} screenIds screens the caller has already found with a scoped read */
async function lockScreens(ctx, screenIds) {
  if (!screenIds.length) return;
  const [row] = await getSequelize().query(LOCK_SCREENS_SQL, {
    replacements: {
      tenantId: ctx.tenantId,
      screenIds: JSON.stringify(screenIds),
      timeoutMs: LOCK_TIMEOUT_MS,
    },
    type: QueryTypes.SELECT,
  });
  // -1 timeout, -2 cancelled, -3 deadlock victim; -999 is a wrong call, never the caller's fault.
  if (row.locked === -999) throw new Error('sp_getapplock refused the call for a screen lock');
  if (row.locked < 0)
    throw new ServiceBusyError('Someone else is changing this screen. Try again in a moment.');
}

const lockScreen = (ctx, screenId) => lockScreens(ctx, [screenId]);

module.exports = { lockScreen, lockScreens, LOCK_SCREENS_SQL };
