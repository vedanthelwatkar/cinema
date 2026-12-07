import { afterEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import { formatShares, fromDistributorRows, parseShares, toDistributorItems } from './distributorShares';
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
});
