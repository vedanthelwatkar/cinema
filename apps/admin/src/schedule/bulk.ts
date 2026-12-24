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

/** @param perDate copies made for one date; the dates are split so that a part stays within the limit */
export function copyAll(request: CopyRequest, dates: string[], perDate: number) {
  const size = Math.min(MAX_DATES, Math.max(1, Math.floor(MAX_COPIES / Math.max(1, perDate))));
  return inParts<string, CopyShowsResultItemsItem>(parts(dates, size), async (part) => {
    const { kind, ...body } = request;
    const answer =
      kind === 'shows'
        ? await api.copyShows({ ...(body as api.CopyShowsBody), dates: part })
        : await api.copyShowDays({ ...(body as api.CopyShowDaysBody), dates: part });
    return (answer.data as CopyShowsResult).items;
  });
}
