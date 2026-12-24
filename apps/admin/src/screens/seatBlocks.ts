// Seat-block helpers (A84): which seats show as blocked on the map, and which days the period
// picker offers, both independent of the browser's own time zone and of table paging.
import type { ScreenLayout, SeatBlock } from '../api/generated/backoffice';
import { tryZonedToUtc } from '../lib/time';

const DAY = 24 * 60 * 60 * 1000;

/** Map cells of seats with an unreleased block (every active block, not one table page). */
export function blockedCells(
  blocks: Pick<SeatBlock, 'seatId' | 'releasedAtUtc'>[],
  cellOf: Map<number, string>,
) {
  return new Set(
    blocks
      .filter((b) => !b.releasedAtUtc)
      .map((b) => cellOf.get(b.seatId))
      .filter((k): k is string => Boolean(k)),
  );
}

/**
 * Whether a calendar day (YYYY-MM-DD, the cinema's wall date) can hold a block start: its last
 * minute in the cinema's zone must be within the 24 h the server allows back. UX only: the
 * server decides.
 */
export function dayAllowed(day: string, timeZone: string, nowMs: number): boolean {
  const end = tryZonedToUtc(`${day}T23:59`, timeZone);
  return end === null || Date.parse(end) >= nowMs - DAY;
}

/** The versions the server says are in use or scheduled (their seats can be blocked), oldest first. */
export function blockableVersions(versions: ScreenLayout[]): ScreenLayout[] {
  return versions
    .filter((v) => v.usage !== null)
    .sort((a, b) => (a.effectiveFrom ?? '').localeCompare(b.effectiveFrom ?? '') || a.version - b.version);
}

/** The version new shows use today (the higher one on the day two overlap); else the first to start. */
export const versionToday = (versions: ScreenLayout[]): ScreenLayout | undefined =>
  versions.filter((v) => v.usage === 'IN_USE').sort((a, b) => b.version - a.version)[0] ?? versions[0];
