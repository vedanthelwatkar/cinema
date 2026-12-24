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

/** A calendar date (YYYY-MM-DD) moved by whole days. */
function addDays(day, days) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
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
      minute: '2-digit',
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
    minute: Number(parts.minute),
  };
}

/**
 * The cinema's business date (YYYY-MM-DD) for a UTC instant: local times before
 * `startHour` belong to the previous day (a 01:30 show is part of yesterday's business).
 * `startHour` is the cinema's own setting and has no default: a guess would move shows to another day.
 */
function businessDate(utc, timeZone, startHour) {
  if (!(utc instanceof Date) || Number.isNaN(utc.getTime())) throw new TypeError('invalid date');
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) throw new RangeError('startHour 0-23');
  const { year, month, day, hour } = localParts(utc, timeZone);
  const d = new Date(Date.UTC(year, month - 1, hour < startHour ? day - 1 : day));
  return d.toISOString().slice(0, 10);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const pad = (n) => String(n).padStart(2, '0');

/**
 * The UTC instant of a business date and a clock time at the cinema (D97), or null when that time
 * doesn't exist there (the hour skipped when clocks go forward). A time before `startHour` belongs to
 * the next calendar day: "00:30" on Friday is early Saturday. When clocks go back a time comes twice;
 * the first one is meant.
 */
function businessTimeToUtc({ businessDate: date, time }, timeZone, startHour) {
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) throw new RangeError('startHour 0-23');
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!d || !t) throw new TypeError('expected { businessDate: YYYY-MM-DD, time: HH:mm }');
  const midnight = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  if (new Date(midnight).toISOString().slice(0, 10) !== date) throw new TypeError('invalid date');
  const hour = Number(t[1]);
  // The wall clock written as if it were UTC; the zone's offset turns it into the real instant.
  const wall = midnight + (hour < startHour ? DAY_MS : 0) + (hour * 60 + Number(t[2])) * 60 * 1000;
  const wallOf = (ms) => {
    const p = localParts(new Date(ms), timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
  // The offsets a day before and after cover both sides of a clock change.
  const instants = [wall - DAY_MS, wall + DAY_MS]
    .map((near) => wall - (wallOf(near) - near))
    .filter((ms) => wallOf(ms) === wall);
  return instants.length ? new Date(Math.min(...instants)) : null;
}

/** The clock time (HH:mm) of a UTC instant in an IANA zone. */
function localTime(utc, timeZone) {
  const { hour, minute } = localParts(utc, timeZone);
  return `${pad(hour)}:${pad(minute)}`;
}

/**
 * A cinema's clock, from its time zone and business-day start: dateOf(utc) → business date, today(),
 * timeOf(utc) → HH:mm, toUtc({ businessDate, time }) → Date, or null for a time that doesn't exist.
 */
const cinemaClock = (timeZone, startHour) => {
  const dateOf = (utc) => businessDate(utc, timeZone, startHour);
  return {
    dateOf,
    today: () => dateOf(new Date()),
    timeOf: (utc) => localTime(utc, timeZone),
    toUtc: (local) => businessTimeToUtc(local, timeZone, startHour),
  };
};

/** ISO string of a date or date-like value, or null for null/undefined (DTO fields). */
const isoOrNull = (v) => (v ? new Date(v).toISOString() : null);

/** DATE column (string or Date, as the driver returns it) → 'YYYY-MM-DD', or null. */
const isoDay = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

module.exports = {
  isoOrNull,
  isoDay,
  nowUtc,
  toIsoUtc,
  addSeconds,
  addDays,
  localParts,
  localTime,
  businessDate,
  businessTimeToUtc,
  cinemaClock,
};
