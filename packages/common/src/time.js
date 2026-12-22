'use strict';
// All stored times are UTC. Cinema-local values are derived with the cinema's IANA time zone.

function nowUtc() {
  return new Date();
}

function toIsoUtc(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new TypeError('invalid date');
  return date.toISOString();
}

function addSeconds(date, seconds) {
  return new Date(date.getTime() + seconds * 1000);
}

const partsCache = new Map();
function formatterFor(timeZone) {
  let f = partsCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    partsCache.set(timeZone, f);
  }
  return f;
}

/** Local calendar parts of a UTC instant in an IANA zone. */
function localParts(utc, timeZone) {
  const parts = {};
  for (const p of formatterFor(timeZone).formatToParts(utc)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
  };
}

/**
 * The cinema's business date (YYYY-MM-DD) for a UTC instant: local times before
 * `startHour` belong to the previous day (a 01:30 show is part of yesterday's business).
 */
function businessDate(utc, timeZone, startHour = 6) {
  if (!(utc instanceof Date) || Number.isNaN(utc.getTime())) throw new TypeError('invalid date');
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) throw new RangeError('startHour 0-23');
  const { year, month, day, hour } = localParts(utc, timeZone);
  const d = new Date(Date.UTC(year, month - 1, hour < startHour ? day - 1 : day));
  return d.toISOString().slice(0, 10);
}

/** ISO string of a date or date-like value, or null for null/undefined (DTO fields). */
const isoOrNull = (v) => (v ? new Date(v).toISOString() : null);

/** DATE column (string or Date, as the driver returns it) → 'YYYY-MM-DD', or null. */
const isoDay = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

module.exports = { isoOrNull, isoDay, nowUtc, toIsoUtc, addSeconds, localParts, businessDate };
