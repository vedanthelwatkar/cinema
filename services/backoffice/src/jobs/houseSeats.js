'use strict';
// House seats back on sale at a show's release time (docs/booking-engine.md → House seats, D83, D90).
// The due shows of every company come from one query; each is then released in its own transaction, in its
// own company's context, under the screen lock.
const {
  // tenancy-check: allow the import; the one call finds the due shows and carries its 'job:' reason
  withSystemContext,
  withTransaction,
  withDeadlockRetry,
  isDbUnavailable,
  getSequelize,
  QueryTypes,
} = require('@cbp/db');
const { ServiceBusyError } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { lockScreen } = require('../services/screenLock');
const { recalculateBlocks } = require('../services/showSeats');

// One run releases at most this many shows; the next run, a minute later, takes the rest.
const MAX_SHOWS = 500;

// A show is due once the release time of any matching rule has come, so the earliest one decides. A rule
// matches on the cinema, its screen or all screens, and the show's business date: the weekday (bit 0 = Monday;
// 1900-01-01 was one) and the optional dates, inclusive. 1440 minutes is the longest a rule can have (CHECK).
// Asked again for one show, in its own company's context, once its screen is locked.
const DUE_SHOWS_SQL = `SELECT TOP (:max) sh.Id AS id, sh.TenantId AS tenantId, sh.ScreenId AS screenId
  FROM dbo.Show sh
 WHERE sh.Status = 'OPEN' AND sh.HouseSeatsReleasedAtUtc IS NULL AND sh.EndsAtUtc > SYSUTCDATETIME()
   AND sh.StartsAtUtc <= DATEADD(MINUTE, 1440, SYSUTCDATETIME())
   AND (:showId IS NULL OR (sh.TenantId = :tenantId AND sh.Id = :showId AND sh.ScreenId = :screenId))
   AND EXISTS (
     SELECT 1 FROM dbo.HouseSeatReleaseRule r
      WHERE r.TenantId = sh.TenantId AND r.CinemaId = sh.CinemaId AND (r.ScreenId IS NULL OR r.ScreenId = sh.ScreenId)
        AND r.DaysOfWeek & POWER(2, DATEDIFF(DAY, '19000101', sh.BusinessDate) % 7) <> 0
        AND (r.FromDate IS NULL OR r.FromDate <= sh.BusinessDate) AND (r.ToDate IS NULL OR r.ToDate >= sh.BusinessDate)
        AND sh.StartsAtUtc <= DATEADD(MINUTE, r.ReleaseMinutesBeforeShow, SYSUTCDATETIME()))
 ORDER BY sh.StartsAtUtc, sh.Id;`;

const JOB_LOCK_SQL = `DECLARE @r INT;
EXEC @r = sp_getapplock @Resource = 'job:releaseHouseSeats', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
SELECT @r AS locked;`;

const STAMP_SQL = `UPDATE dbo.Show
   SET HouseSeatsReleasedAtUtc = SYSUTCDATETIME(), UpdatedAtUtc = SYSUTCDATETIME(), UpdatedBy = NULL
OUTPUT INSERTED.HouseSeatsReleasedAtUtc AS releasedAt
 WHERE TenantId = :tenantId AND Id = :showId AND Status = 'OPEN' AND HouseSeatsReleasedAtUtc IS NULL;`;

const query = (sql, replacements = {}) =>
  getSequelize().query(sql, { replacements, type: QueryTypes.SELECT });

const dueShows = (max, show = {}) =>
  query(DUE_SHOWS_SQL, {
    max,
    showId: show.id ?? null,
    tenantId: show.tenantId ?? null,
    screenId: show.screenId ?? null,
  });

/** @returns {Promise<'locked'|'gone'|'released'>} locked: another instance is running this job */
function releaseShow(show) {
  const ctx = { tenantId: show.tenantId };
  return withDeadlockRetry(() =>
    withTransaction(ctx, async () => {
      const [{ locked }] = await query(JOB_LOCK_SQL);
      if (locked < 0) return 'locked';
      await lockScreen(ctx, show.screenId);
      // The show or its rules may have changed since it was found.
      if (!(await dueShows(1, show)).length) return 'gone';
      const [stamped] = await query(STAMP_SQL, { tenantId: show.tenantId, showId: show.id });
      if (!stamped) return 'gone';
      const seats = await recalculateBlocks(ctx, show.screenId, { showId: show.id });
      await audit(ctx, {
        action: 'HOUSE_SEATS_RELEASED',
        entity: 'Show',
        entityId: show.id,
        after: { houseSeatsReleasedAtUtc: stamped.releasedAt, seatsChanged: seats.length },
      });
      return 'released';
    }),
  );
}

/** @returns {Promise<{ released: number, busy: number, skipped: boolean }>} busy: left for the next run */
async function releaseHouseSeats({ maxShows = MAX_SHOWS } = {}) {
  const due = await withSystemContext('job:releaseHouseSeats', () => dueShows(maxShows));
  const busyScreens = new Set();
  const errors = [];
  let released = 0;
  let busy = 0;
  for (const show of due) {
    // Its other shows would only wait for the same lock again.
    if (busyScreens.has(show.screenId)) {
      busy += 1;
      continue;
    }
    try {
      const outcome = await releaseShow(show);
      if (outcome === 'locked') return { released, busy, skipped: true };
      if (outcome === 'released') released += 1;
    } catch (err) {
      if (err instanceof ServiceBusyError) {
        busyScreens.add(show.screenId);
        busy += 1;
      } else if (isDbUnavailable(err)) throw err;
      // One show that fails doesn't keep the others from being released.
      else errors.push(err);
    }
  }
  if (errors.length)
    throw new Error(
      `house seats: ${errors.length} failed, ${released} released; first: ${errors[0].message}`,
      { cause: errors[0] },
    );
  return { released, busy, skipped: false };
}

module.exports = { releaseHouseSeats, DUE_SHOWS_SQL, JOB_LOCK_SQL, STAMP_SQL };
