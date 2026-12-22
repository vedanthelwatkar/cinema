import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { settle } from '../test/settle';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import { useAuth } from '../auth/store';
import { hasUnsaved } from '../lib/unsaved';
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
  cleanup(); // before the auth store changes, or the page re-renders outside act
  useAuth.setState({ me: null });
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
      await settle(300);
      expect(gets.filter((u) => u === `/api/admin/movies/7/${path}`)).toHaveLength(1);
    }
  });

  test('A81: after a stale write, Reload hands the reloaded rowVersion to the next save', async () => {
    const puts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        // after the refused save: someone else's newer version, everywhere
        const now = puts.length ? 'AAAAAAAAB9J=' : movie.rowVersion;
        if (url === '/api/admin/movies/7') return json(200, { ...movie, rowVersion: now });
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
          return json(200, { rowVersion: now, items: [item] });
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
    await settle(100);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    expect(puts).toEqual([movie.rowVersion, 'AAAAAAAAB9J=']);
  });

  /** The movie page with `routes` answering first; everything else is an empty list. */
  const serve = (routes: (url: string, method: string, init: RequestInit) => Response | undefined) => {
    const puts: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        if (method === 'PUT') puts.push({ url, body: JSON.parse(init.body as string) });
        const own = routes(url, method, init);
        if (own) return own;
        if (url === '/api/admin/movies/7') return json(200, movie);
        return json(200, { rowVersion: movie.rowVersion, items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    return puts;
  };

  test("D87: another user's edit seen by one tab is announced; the main form still sends its own version", async () => {
    const puts = serve((url, method) =>
      url.endsWith('/credits')
        ? json(200, { rowVersion: 'AAAAAAAAB9Z=', items: [] })
        : method === 'PUT'
          ? json(409, { error: { code: 'STALE_WRITE', message: 'stale' } })
          : undefined,
    );
    renderMovie();
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Cast & crew' }));
    expect(await screen.findByText(/Someone else changed this record/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Details' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await settle(50);
    expect(puts.map((p) => p.body.rowVersion)).toEqual([movie.rowVersion]);
  });

  test('typing on one tab survives a visit to another', async () => {
    serve(() => undefined);
    renderMovie();
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Tag line'), 'Coming soon');
    await userEvent.click(screen.getByRole('tab', { name: 'Media' }));
    await userEvent.type(await screen.findByLabelText(/Trailer URL/), 'https://y');
    await userEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByLabelText('Tag line')).toHaveValue('Coming soon');
    await userEvent.click(screen.getByRole('tab', { name: 'Media' }));
    expect(screen.getByLabelText(/Trailer URL/)).toHaveValue('https://y');
  });

  test('certificate: the saved file downloads, a new upload only after its save; the form locks while uploading; Remove clears every field', async () => {
    let finish!: (r: Response) => void;
    const saved = {
      certificateNumber: 'C-1',
      issuedOn: '2026-12-01',
      filePath: 'cert/a.pdf',
      fileName: 'a.pdf',
    };
    const puts = serve((url, method) => {
      if (url.endsWith('/uploads/movie-certificate'))
        return new Promise<Response>((r) => (finish = r)) as unknown as Response;
      if (url.endsWith('/certificate'))
        return json(200, { rowVersion: movie.rowVersion, certificate: method === 'PUT' ? null : saved });
      return undefined;
    });
    renderMovie();
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Censor certificate' }));
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
    const number = screen.getByLabelText('Certificate number');
    await waitFor(() => expect(number).toBeEnabled());

    const picker = document.querySelector<HTMLInputElement>('input[type=file][accept="application/pdf"]')!;
    await userEvent.upload(picker, new File(['%PDF'], 'b.pdf', { type: 'application/pdf' }));
    await waitFor(() => expect(number).toBeDisabled());
    await act(async () => finish(json(201, { paths: { document: 'cert/b.pdf' }, urls: {} })));
    expect(await screen.findByText('b.pdf')).toBeInTheDocument();
    await waitFor(() => expect(number).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
    expect(hasUnsaved()).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: /Remove/ }));
    expect(number).toHaveValue('');
    expect(screen.getByText('No file')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ rowVersion: movie.rowVersion, certificate: null });
  });

  test('read-only staff see the tabs but nothing to save', async () => {
    useAuth.setState({ me: { permissions: { Movies: ['read'] } } as never });
    serve(() => undefined);
    renderMovie();
    expect(await screen.findByText('The Film')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Media' }));
    expect(await screen.findByLabelText(/Trailer URL/)).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});
