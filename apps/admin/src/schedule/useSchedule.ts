// What the schedule page reads: the cinema's clock, its screens and its shows.
import { useQuery } from '@tanstack/react-query';
import * as api from '../api/generated/backoffice';
import type { Cinema, CinemaPage, Screen, Show, ShowPage, TimeZone } from '../api/generated/backoffice';
import { listAll } from '../masters/resources';
import type { CinemaClock } from './timeline';

/** Under 'cinema-zone', which every save refreshes: an old zone or day start would misplace shows. */
export function useCinemaClock(cinemaId: number | null) {
  return useQuery({
    queryKey: ['cinema-zone', cinemaId, 'clock'],
    enabled: cinemaId !== null,
    staleTime: 300_000,
    queryFn: async (): Promise<CinemaClock> => {
      const cinema = (await api.getCinema(cinemaId!)).data as Cinema;
      const zone = (await api.getTimeZone(cinema.timeZoneId)).data as TimeZone;
      return {
        cinemaId: cinema.id,
        name: cinema.name,
        timeZone: zone.ianaName,
        dayStartHour: cinema.businessDayStartHour,
        trailerMinutes: cinema.defaultTrailerMinutes ?? 0,
        bookingClosesMinutes: cinema.defaultBookingClosesMinutes ?? -10,
      };
    },
  });
}

/** The only cinema this user can see, so they don't have to pick it; null when there are more. */
export function useOnlyCinema(enabled: boolean) {
  return useQuery({
    queryKey: ['cinemas', 'only'],
    enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const page = (await api.listCinemas({ isActive: true, pageSize: 2 })).data as CinemaPage;
      return page.total === 1 ? (page.items[0]?.id ?? null) : null;
    },
  });
}

export function useCinemaScreens(cinemaId: number | null) {
  return useQuery({
    queryKey: ['screens', 'list', { cinemaId, all: true }],
    enabled: cinemaId !== null,
    staleTime: 60_000,
    queryFn: async () => (await listAll(api.listScreens, { cinemaId, sort: 'code' })) as unknown as Screen[],
  });
}

export interface ShowRange {
  cinemaId: number;
  fromDate: string;
  toDate: string;
}

/** Every show of the range. No cap: a schedule that silently misses shows is worse than a slow one. */
export async function loadShows(range: ShowRange): Promise<Show[]> {
  // by id: a show added while the pages load moves the others, and one may come twice
  const shows = new Map<number, Show>();
  for (let page = 1; ; page += 1) {
    const res = (await api.listShows({ ...range, page, pageSize: 100, sort: 'startsAt' })).data as ShowPage;
    for (const s of res.items) shows.set(s.id, s);
    if (!res.items.length || page * res.pageSize >= res.total) return [...shows.values()];
  }
}

export function useShows(range: ShowRange | null) {
  return useQuery({
    queryKey: ['shows', 'list', range],
    enabled: range !== null,
    queryFn: () => loadShows(range!),
  });
}
