// Seat-block helpers (A84): which seats show as blocked on the map, and which days the period
// picker offers, both independent of the browser's own time zone and of table paging.
import { describeError } from '../api/errors';
import type { ScreenLayout, SeatBlock, SeatBlockList } from '../api/generated/backoffice';
import type { ApiError } from '../api/http';
import { formatDateTime, tryZonedToUtc } from '../lib/time';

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

/** A 409 of blocking seats, with the seats (and the shows they are booked for) it names. */
export function blockRefusal(err: ApiError, timeZone: string): string {
  const d = err.details as
    { reason?: string; seats?: string[]; shows?: { id: number; startsAtUtc: string }[] } | undefined;
  const seats = d?.seats?.join(', ');
  if (d?.reason === 'OVERLAP' && seats) return `Already blocked in this period: ${seats}`;
  if (d?.reason !== 'SEATS_BOOKED' || !seats) return describeError(err);
  const starts = [...new Set((d.shows ?? []).map((s) => formatDateTime(s.startsAtUtc, timeZone)))];
  return `Nothing was blocked. Already booked: ${seats}${starts.length ? `, for the shows of ${starts.join('; ')}` : ''}`;
}

/** Nothing left to release: released already, or its time is over. */
export const isOver = (b: Pick<SeatBlock, 'releasedAtUtc' | 'toUtc'>, nowMs: number): boolean =>
  b.releasedAtUtc !== null || (b.toUtc !== null && Date.parse(b.toUtc) <= nowMs);

/** "v1: A1, A2; v2: A1" */
export const otherLayoutsText = (list: SeatBlockList['otherLayouts']): string =>
  list.map((l) => `v${String(l.version)}: ${l.seatLabels.join(', ')}`).join('; ');

/** "A1, A2 (show 5); B1 (show 6)" */
export function heldText(held: SeatBlockList['heldSeats']): string {
  const byShow = new Map<number, string[]>();
  for (const h of held) byShow.set(h.showId, [...(byShow.get(h.showId) ?? []), h.seatLabel]);
  return [...byShow].map(([id, seats]) => `${seats.join(', ')} (show ${String(id)})`).join('; ');
}
