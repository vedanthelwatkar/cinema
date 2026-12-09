import { afterEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import {
  formatShares,
  fromDistributorRows,
  parseShares,
  sharesProblem,
  toDistributorItems,
} from './distributorShares';
import { MoviePage } from './MoviePage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

describe('distributor shares', () => {
  test('"week=percent" text ↔ basis points; blanks and spaces ignored', () => {
    expect(parseShares(' 1=50, 2=42.5 ,, 0=30')).toEqual([
      { weekNo: 1, shareBp: 5000 },
      { weekNo: 2, shareBp: 4250 },
      { weekNo: 0, shareBp: 3000 },
    ]);
    expect(formatShares([{ weekNo: 1, shareBp: 4250 }])).toBe('1=42.5');
  });

  test('A83: malformed entries are a field error, never a 0% or a flat rate', () => {
    for (const bad of ['1=', '=50', '1=50=60', 'a=50', '1=50%', '1=1.005', '1=-5'])
      expect(sharesProblem(bad)).toMatch(/week=percent/);
    expect(sharesProblem('')).toMatch(/at least one/);
    expect(sharesProblem('1=50, 2=42.5')).toBeNull();
  });

  test('A83: percent → basis points with integer arithmetic (no float drift)', () => {
    expect(parseShares('1=1.01, 2=50.05, 3=0.29, 4=100')).toEqual([
      { weekNo: 1, shareBp: 101 },
      { weekNo: 2, shareBp: 5005 },
      { weekNo: 3, shareBp: 29 },
      { weekNo: 4, shareBp: 10000 },
    ]);
    expect(formatShares([{ weekNo: 3, shareBp: 29 }])).toBe('3=0.29');
  });

  test('rows round-trip through the form shape; empty toDate → null', () => {
    const tab = fromDistributorRows({
      rowVersion: 'rv',
      items: [
        {
          distributorId: 1,
          distributorName: 'D',
          filmTerritoryId: 2,
          filmTerritoryName: 'T',
          fromDate: '2026-12-25',
          toDate: null,
          shares: [{ weekNo: 1, shareBp: 5000 }],
        },
      ],
    });
    expect((tab.items[0] as unknown as { shares: string }).shares).toBe('1=50');
    expect(
      toDistributorItems([
        { distributorId: 1, filmTerritoryId: 2, fromDate: '2026-12-25', toDate: '', shares: '1=50' },
      ]),
    ).toEqual([
      {
        distributorId: 1,
        filmTerritoryId: 2,
        fromDate: '2026-12-25',
        toDate: null,
        shares: [{ weekNo: 1, shareBp: 5000 }],
      },
    ]);
  });
});

describe('MoviePage', () => {
  const movie = {
    id: 7,
    code: 'M1',
    title: 'The Film',
    durationMinutes: 150,
    censorRatingId: 1,
    releaseDate: '2026-12-25',
    filmType: 'REGIONAL',
    trailerUrl: null,
    isActive: true,
    rowVersion: 'AAAAAAAAB9E=',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    updatedAtUtc: '2026-12-01T00:00:00.000Z',
  };

  test('loads the movie; the sales channel tab saves the whole list with the movie rowVersion', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body as string | undefined });
        if (url === '/api/admin/movies/7' && method === 'GET') return json(200, movie);
        if (url === '/api/admin/movies/7/sales-channels') {
          const body = init.body
            ? (JSON.parse(init.body as string) as { items: { isAllowed: boolean }[] })
            : null;
          return json(200, {
            rowVersion: body ? 'AAAAAAAAB9I=' : movie.rowVersion,
            items: [
              {
                salesChannelId: 1,
                name: 'Web',
                code: 'WEB',
                channelType: 'ONLINE',
                isAllowed: body ? body.items[0]!.isAllowed : true,
              },
            ],
          });
        }
        if (url.startsWith('/api/admin/')) return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
        return json(404, { error: { code: 'NOT_FOUND', message: 'x' } });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AntApp>
          <MemoryRouter initialEntries={['/movies/7']}>
            <Routes>
              <Route path="/movies/:id" element={<MoviePage />} />
            </Routes>
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Sales channels' }));
    const toggle = await screen.findByRole('switch', { name: 'Allowed 0' });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(JSON.parse(put.body!)).toEqual({
      rowVersion: 'AAAAAAAAB9E=',
      items: [{ salesChannelId: 1, isAllowed: false }],
    });
    for (const t of [
      'Languages & formats',
      'Cast & crew',
      'Distributors & share',
      'Media',
      'Cinema intervals',
    ])
      await userEvent.click(screen.getByRole('tab', { name: t }));
  });

  const renderMovie = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AntApp>
          <MemoryRouter initialEntries={['/movies/7']}>
            <Routes>
              <Route path="/movies/:id" element={<MoviePage />} />
            </Routes>
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
  };

  test('A7.1: opening a list tab loads it once, not in a loop', async () => {
    const gets: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if ((init.method ?? 'GET') === 'GET') gets.push(url);
        if (url === '/api/admin/movies/7') return json(200, movie);
        if (/\/movies\/7\/(credits|distributors|cinema-intervals)$/.test(url))
          return json(200, { rowVersion: movie.rowVersion, items: [] });
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    renderMovie();
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    for (const [tab, path] of [
      ['Cast & crew', 'credits'],
      ['Distributors & share', 'distributors'],
      ['Cinema intervals', 'cinema-intervals'],
    ] as const) {
      await userEvent.click(screen.getByRole('tab', { name: tab }));
      await new Promise((r) => setTimeout(r, 300));
      expect(gets.filter((u) => u === `/api/admin/movies/7/${path}`)).toHaveLength(1);
    }
  });

  test('A81: after a stale write, Reload hands the reloaded rowVersion to the next save', async () => {
    const puts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        if (url === '/api/admin/movies/7') return json(200, movie);
        if (url === '/api/admin/movies/7/sales-channels') {
          const item = {
            salesChannelId: 1,
            name: 'Web',
            code: 'WEB',
            channelType: 'ONLINE',
            isAllowed: true,
          };
          if (method === 'PUT') {
            puts.push(JSON.parse(init.body as string).rowVersion as string);
            if (puts.length === 1)
              return json(409, { error: { code: 'STALE_WRITE', message: 'stale', requestId: 'r' } });
            return json(200, { rowVersion: 'AAAAAAAAB9M=', items: [item] });
          }
          // first GET: the version the page has; later GETs: someone else saved meanwhile
          return json(200, { rowVersion: puts.length ? 'AAAAAAAAB9J=' : movie.rowVersion, items: [item] });
        }
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    renderMovie();
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Sales channels' }));
    await screen.findByRole('switch', { name: 'Allowed 0' });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reload' }));
    await new Promise((r) => setTimeout(r, 100));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    expect(puts).toEqual([movie.rowVersion, 'AAAAAAAAB9J=']);
  });
});
