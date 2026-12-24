// Opening and copying many shows: more than one request can take is sent in parts, one after the other. If a part
// fails, the answers so far are kept and the rest isn't sent.
import * as api from '../api/generated/backoffice';
import type {
  CopyShowsResult,
  CopyShowsResultItemsItem,
  OpenShowsResult,
  OpenShowsResultItemsItem,
  Show,
} from '../api/generated/backoffice';

/** The server's limits per request. */
export const MAX_OPEN = 50;
export const MAX_COPIES = 200;
export const MAX_DATES = 31;

export interface BulkResult<T> {
  items: T[];
  /** what stopped it, or null when every part was answered */
  error: unknown;
}

export const parts = <T>(list: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

async function inParts<P, T>(list: P[][], send: (part: P[]) => Promise<T[]>): Promise<BulkResult<T>> {
  const items: T[] = [];
  for (const part of list)
    try {
      items.push(...(await send(part)));
    } catch (error) {
      return { items, error };
    }
  return { items, error: null };
}

export const openAll = (shows: Pick<Show, 'id' | 'rowVersion'>[]) =>
  inParts<Pick<Show, 'id' | 'rowVersion'>, OpenShowsResultItemsItem>(
    parts(shows, MAX_OPEN),
    async (part) =>
      (
        (await api.openShows({ shows: part.map(({ id, rowVersion }) => ({ id, rowVersion })) }))
          .data as OpenShowsResult
      ).items,
  );

export type CopyRequest =
  | { kind: 'shows'; showIds: number[]; screenIds?: number[]; time?: string }
  | { kind: 'day'; cinemaId: number; fromDate: string; screenIds?: number[] };

/**
 * Sent in parts that each stay within the server's limits: fewer dates at once, and when one date alone is too
 * much, fewer shows or screens as well.
 * @param shows the shows being copied: the chosen ones, or those of the day
 */
export function copyAll(
  request: CopyRequest,
  dates: string[],
  shows: Pick<Show, 'id' | 'screenId'>[],
): Promise<BulkResult<CopyShowsResultItemsItem>> {
  const perDate = (r: CopyRequest) =>
    r.kind === 'shows'
      ? r.showIds.length * (r.screenIds?.length ?? 1)
      : shows.filter((s) => !r.screenIds || r.screenIds.includes(s.screenId)).length;
  const split = (r: CopyRequest): CopyRequest[] => {
    if (perDate(r) <= MAX_COPIES) return [r];
    const halves = <T>(list: T[]) => parts(list, Math.ceil(list.length / 2));
    if (r.kind === 'shows' && r.showIds.length > 1)
      return halves(r.showIds).flatMap((showIds) => split({ ...r, showIds }));
    const screenIds = r.screenIds ?? [...new Set(shows.map((s) => s.screenId))];
    // One screen holds far fewer shows a day than the limit: the server has the last word.
    if (screenIds.length < 2) return [r];
    return halves(screenIds).flatMap((ids) => split({ ...r, screenIds: ids }));
  };
  const list = split(request).flatMap((r) => {
    const size = Math.min(MAX_DATES, Math.max(1, Math.floor(MAX_COPIES / Math.max(1, perDate(r)))));
    return parts(dates, size).map((some) => ({ request: r, dates: some }));
  });
  return inParts(parts(list, 1), async ([part]) => {
    const { kind, ...body } = part!.request;
    const answer =
      kind === 'shows'
        ? await api.copyShows({ ...(body as api.CopyShowsBody), dates: part!.dates })
        : await api.copyShowDays({ ...(body as api.CopyShowDaysBody), dates: part!.dates });
    return (answer.data as CopyShowsResult).items;
  });
}
