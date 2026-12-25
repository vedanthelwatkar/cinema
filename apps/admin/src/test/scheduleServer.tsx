// A small stand-in for the back office, for the schedule tests: one cinema, two screens, one film.
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';
import type { Show, ShowDetail } from '../api/generated/backoffice';
import { SchedulePage } from '../schedule/SchedulePage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** 24 Dec 2026, 18:30 to 21:15 in Mumbai, then 15 minutes of cleaning. */
export const show: Show = {
  id: 5,
  cinemaId: 1,
  screenId: 11,
  screenName: 'Screen 1',
  movieId: 7,
  movieTitle: 'The Film',
  languageId: 1,
  movieFormatId: 1,
  soundFormatId: null,
  censorRatingId: 1,
  screenLayoutId: null,
  businessDate: '2026-12-24',
  time: '18:30',
  startsAtUtc: '2026-12-24T13:00:00.000Z',
  endsAtUtc: '2026-12-24T15:45:00.000Z',
  durationMinutes: 150,
  intervalMinutes: 15,
  endCreditMinutes: 5,
  trailerMinutes: 0,
  cleaningMinutes: 15,
  bookingOpensAtUtc: null,
  bookingClosesMinutes: -10,
  status: 'DRAFT',
  isSpecialShow: false,
  isPaidPreview: false,
  openedAtUtc: null,
  cancelledAtUtc: null,
  remarks: null,
  rowVersion: 'AAAAAAAAB9E=',
};
export const detail: ShowDetail = {
  ...show,
  prices: [{ seatCategoryId: 21, pricePaise: 22000, price3dPaise: null }],
  salesChannels: [
    { salesChannelId: 31, name: 'Web', code: 'WEB', channelType: 'ONLINE', isAvailable: true, isOpen: true },
    {
      salesChannelId: 32,
      name: 'Partner',
      code: 'P',
      channelType: 'ONLINE',
      isAvailable: true,
      isOpen: false,
    },
  ],
};

const named = (id: number, name: string, more: object = {}) => ({
  id,
  name,
  code: name.toUpperCase(),
  isActive: true,
  rowVersion: 'x',
  ...more,
});
const LISTS: Record<string, object[]> = {
  '/api/admin/screens': [named(11, 'Screen 1'), named(12, 'Screen 2')],
  '/api/admin/movies': [
    named(7, 'x', { code: 'F7', title: 'The Film' }),
    named(8, 'x', { code: 'F8', title: 'Second Film' }),
  ],
  '/api/admin/masters/seat-categories': [
    named(21, 'Gold', { colorHex: '#FFD700' }),
    named(22, 'Silver', { colorHex: '#C0C0C0' }),
  ],
  '/api/admin/masters/sales-channels': [
    named(31, 'Web', { allowedModules: ['TICKETING'] }),
    named(32, 'Partner', { allowedModules: ['TICKETING'] }),
    named(33, 'Snacks', { allowedModules: ['FNB'] }),
  ],
  '/api/admin/global-masters/languages': [named(1, 'Hindi'), named(2, 'Tamil')],
  '/api/admin/global-masters/movie-formats': [
    named(1, '2D', { is3D: false }),
    named(2, '3D', { is3D: true }),
    named(3, 'IMAX', { is3D: false }),
  ],
  '/api/admin/global-masters/sound-formats': [named(1, 'Stereo')],
};
const ONE: Record<string, unknown> = {
  '/api/admin/cinemas/1': {
    ...named(1, 'Multiplex'),
    timeZoneId: 9,
    businessDayStartHour: 6,
    defaultTrailerMinutes: 12,
    defaultBookingClosesMinutes: -30,
  },
  '/api/admin/global-masters/time-zones/9': { id: 9, ianaName: 'Asia/Kolkata' },
  '/api/admin/shows/5': detail,
  '/api/admin/movies/7': named(7, 'x', { code: 'F7', title: 'The Film' }),
  '/api/admin/movies/7/classification': {
    languageIds: [1],
    movieFormatIds: [1, 3],
    soundFormatIds: [1],
    genreIds: [],
    rowVersion: 'x',
  },
  '/api/admin/movies/7/sales-channels': {
    rowVersion: 'x',
    items: [
      { salesChannelId: 31, name: 'Web', code: 'WEB', channelType: 'ONLINE', isAllowed: true },
      { salesChannelId: 33, name: 'Snacks', code: 'S', channelType: 'ONLINE', isAllowed: true },
    ],
  },
  '/api/admin/screens/11/formats': { movieFormatIds: [1, 2], rowVersion: 'x' },
};

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown> | null;
}
type Answer = [status: number, body: unknown];

/** `answer` may take over a call; everything else comes from the lists above. */
export function stubServer(shows: Show[], answer: (call: Call) => Answer | undefined = () => undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const at = new URL(url, 'http://admin.test');
      const call: Call = {
        method: init.method ?? 'GET',
        path: at.pathname,
        query: at.searchParams,
        body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
      };
      calls.push(call);
      const own = answer(call);
      if (own) return json(...own);
      if (call.path === '/api/admin/shows' && call.method === 'GET') {
        const page = Number(at.searchParams.get('page'));
        const size = Number(at.searchParams.get('pageSize'));
        const items = shows.slice((page - 1) * size, page * size);
        return json(200, { items, page, pageSize: size, total: shows.length });
      }
      if (call.method !== 'GET') return json(200, detail);
      if (ONE[call.path]) return json(200, ONE[call.path]);
      const items = LISTS[call.path] ?? [];
      return json(200, { items, page: 1, pageSize: 100, total: items.length });
    }),
  );
  return calls;
}

export const refuse = (status: number, code: string, details?: unknown): Answer => [
  status,
  { error: { code, message: `Refused: ${code}`, details, requestId: 'r1' } },
];

export function renderSchedule(search = '?cinemaId=1&date=2026-12-24') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AntApp>
        <MemoryRouter initialEntries={[`/schedules${search}`]}>
          <SchedulePage />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
}
