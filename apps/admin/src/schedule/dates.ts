// Business dates are plain calendar days (YYYY-MM-DD): counted and named without any time zone, so the
// browser's own zone can never move one.
import { utcToZoned } from '../lib/time';

/** A business date moved by whole days. */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** A real day a schedule can be shown for; a hand-edited URL or a half-typed year is not. */
export function isDay(text: string | null): text is string {
  if (!text || !/^20\d{2}-\d{2}-\d{2}$/.test(text)) return false;
  const at = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
}

/** The seven business dates of the week view, starting with the chosen one. */
export const weekFrom = (day: string): string[] => Array.from({ length: 7 }, (_, i) => addDays(day, i));

/** Every date from the first to the last; null when they are no range or more than `max`. */
export function daysBetween(from: string, to: string, max: number): string[] | null {
  if (!isDay(from) || !isDay(to) || to < from) return null;
  const count = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  return count > max ? null : Array.from({ length: count }, (_, i) => addDays(from, i));
}

const dayName = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  weekday: 'short',
  day: '2-digit',
  month: 'short',
});
/** "2026-12-24" → "Thu, 24 Dec" */
export const dayLabel = (day: string): string => dayName.format(new Date(`${day}T00:00:00Z`));

/** The business date the cinema is in now: before its day start it is still yesterday's. */
export function businessToday(timeZone: string, dayStartHour: number, now = new Date()): string {
  const wall = utcToZoned(now.toISOString(), timeZone);
  const day = wall.slice(0, 10);
  return Number(wall.slice(11, 13)) < dayStartHour ? addDays(day, -1) : day;
}

/** The clock (HH:mm) of a UTC instant at the cinema. */
export const clockAt = (utc: string, timeZone: string): string => utcToZoned(utc, timeZone).slice(11);
