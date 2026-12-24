'use strict';
// A cinema's clock: UTC instant → its business date (D5, D6, D32). The only place that reads a
// cinema's time zone and business-day start for a date; the arithmetic is cinemaClock() in
// @cbp/common/time, for code that already holds both values. Call inside withTransaction.
const { getSequelize, QueryTypes } = require('@cbp/db');
const { NotFoundError } = require('@cbp/common/errors');
const { cinemaClock } = require('@cbp/common/time');

const SCREEN_CLOCK_SQL = `SELECT tz.TimeZoneCode AS IanaName, c.BusinessDayStartHour
  FROM dbo.Screen sc
  JOIN dbo.Cinema c ON c.TenantId = sc.TenantId AND c.Id = sc.CinemaId
  JOIN Master.TimeZone tz ON tz.TimeZoneId = c.TimeZoneId
 WHERE sc.TenantId = :tenantId AND sc.Id = :screenId;`;

const CINEMA_CLOCK_SQL = `SELECT tz.TimeZoneCode AS IanaName, c.BusinessDayStartHour
  FROM dbo.Cinema c
  JOIN Master.TimeZone tz ON tz.TimeZoneId = c.TimeZoneId
 WHERE c.TenantId = :tenantId AND c.Id = :cinemaId;`;

async function load(sql, replacements) {
  const [row] = await getSequelize().query(sql, { replacements, type: QueryTypes.SELECT });
  if (!row) throw new NotFoundError();
  return cinemaClock(row.IanaName, row.BusinessDayStartHour);
}

/** The clock of the screen's cinema (one query). The caller has checked the cinema scope. */
const clockOfScreen = (ctx, screenId) => load(SCREEN_CLOCK_SQL, { tenantId: ctx.tenantId, screenId });
/** The clock of a cinema (one query). The caller has checked the cinema scope. */
const clockOfCinema = (ctx, cinemaId) => load(CINEMA_CLOCK_SQL, { tenantId: ctx.tenantId, cinemaId });

module.exports = { clockOfScreen, clockOfCinema, SCREEN_CLOCK_SQL, CINEMA_CLOCK_SQL };
