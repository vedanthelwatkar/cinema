// Where shows sit on the day view. Positions come from UTC instants only, so a clock change or the
// browser's zone can't shift a block; the cinema's zone is used for the texts.
import type { Screen, Show } from '../api/generated/backoffice';
import { zonedToUtc } from '../lib/time';
import { addDays, clockAt } from './dates';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface CinemaClock {
  cinemaId: number;
  name: string;
  timeZone: string;
  dayStartHour: number;
  /** trailers and advertisements of a new show */
  trailerMinutes: number;
  bookingClosesMinutes: number;
}

export interface ScreenRow {
  id: number;
  name: string;
  isActive: boolean;
}

/** The cinema's active screens in list order, then any other screen that has a show. */
export function screenRows(screens: Pick<Screen, 'id' | 'name' | 'isActive'>[], shows: Show[]): ScreenRow[] {
  const used = new Map(shows.map((s) => [s.screenId, s.screenName]));
  const listed = screens.filter((s) => s.isActive || used.has(s.id));
  const known = new Set(listed.map((s) => s.id));
  return [
    ...listed.map(({ id, name, isActive }) => ({ id, name, isActive })),
    // not in the list: the screens could not be loaded
    ...[...used].filter(([id]) => !known.has(id)).map(([id, name]) => ({ id, name, isActive: false })),
  ];
}

const startMs = (s: Show) => Date.parse(s.startsAtUtc);
const endMs = (s: Show) => Date.parse(s.endsAtUtc);
/** The screen is free again: the end plus cleaning. */
export const freeAtUtc = (s: Show): string => new Date(endMs(s) + s.cleaningMinutes * MINUTE).toISOString();
const freeMs = (s: Show) => endMs(s) + s.cleaningMinutes * MINUTE;

const dayStartMs = (day: string, clock: CinemaClock) =>
  Date.parse(zonedToUtc(`${day}T${String(clock.dayStartHour).padStart(2, '0')}:00`, clock.timeZone));

/** Shows of the date before that still take their screen when this day starts, cleaning included. */
export const runningIn = (day: string, clock: CinemaClock, shows: Show[]): Show[] =>
  shows.filter((s) => s.businessDate < day && s.status !== 'CANCELLED' && freeMs(s) > dayStartMs(day, clock));

export interface Axis {
  fromMs: number;
  /** length of the drawn day in minutes */
  minutes: number;
  hours: { at: number; label: string }[];
}

/** One business day from the cinema's day start; longer when a late show runs past the next one. */
export function dayAxis(day: string, clock: CinemaClock, shows: Show[]): Axis {
  const fromMs = dayStartMs(day, clock);
  const nextMs = dayStartMs(addDays(day, 1), clock);
  const lastMs = Math.max(nextMs, ...shows.map(freeMs));
  const count = Math.ceil((lastMs - fromMs) / HOUR);
  return {
    fromMs,
    minutes: count * 60,
    hours: Array.from({ length: count }, (_, i) => ({
      at: i * 60,
      label: clockAt(new Date(fromMs + i * HOUR).toISOString(), clock.timeZone),
    })),
  };
}

/** A show in minutes from the start of the axis. */
export const placeShow = (s: Show, axis: Axis) => ({
  start: (startMs(s) - axis.fromMs) / MINUTE,
  length: (endMs(s) - startMs(s)) / MINUTE,
  cleaning: s.cleaningMinutes,
});

/**
 * The line each show of a screen is drawn on, so none covers another: a cancelled show may share its
 * time with the one that replaced it, and goes below.
 */
export function packLanes(shows: Show[]): { lanes: number; laneOf: Map<number, number> } {
  const cancelled = (s: Show) => (s.status === 'CANCELLED' ? 1 : 0);
  const order = [...shows].sort((a, b) => cancelled(a) - cancelled(b) || startMs(a) - startMs(b));
  const lanes: Show[][] = [];
  const laneOf = new Map<number, number>();
  for (const s of order) {
    const fits = (lane: Show[]) => lane.every((o) => freeMs(s) <= startMs(o) || startMs(s) >= freeMs(o));
    let i = lanes.findIndex(fits);
    if (i < 0) i = lanes.push([]) - 1;
    lanes[i]!.push(s);
    laneOf.set(s.id, i);
  }
  return { lanes: Math.max(1, lanes.length), laneOf };
}
