import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import type { Me } from '../api/generated/backoffice';
import { MasterListPage } from './MasterListPage';
import { SIMPLE_MASTERS } from './resources';
import { SHARED_LISTS } from './sharedLists';

const india = { id: 3, name: 'India', iso2: 'IN', phoneCode: '+91', isActive: true, rowVersion: 'AAAA' };
const page = (items: unknown[]) =>
  new Response(JSON.stringify({ items, total: items.length, page: 1, pageSize: 25 }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function show(me: Partial<Me>, key = 'countries', row: unknown = india) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return page([row]);
    }),
  );
  useAuth.setState({ me: me as Me });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <AntApp>
          <MasterListPage resource={SHARED_LISTS.find((l) => l.key === key)!} />
        </AntApp>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return urls;
}

afterEach(() => {
  cleanup(); // before the sign-out below, so no mounted page reacts to it
  vi.unstubAllGlobals();
  useAuth.setState({ me: null });
});

describe('shared lists (D100)', () => {
  test('a platform admin holds no permissions but may add and edit', async () => {
    const urls = show({ isPlatformAdmin: true, permissions: {}, tenantWide: true });
    expect(await screen.findByText('India')).toBeInTheDocument();
    expect(screen.getByText('+91')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /new country/i })).toBeInTheDocument();
    expect(urls[0]).toContain('/platform/masters/countries');
  });

  test('company staff are not offered New, whatever their role holds', async () => {
    show({ isPlatformAdmin: false, permissions: { Masters: ['read', 'create', 'edit'] }, tenantWide: true });
    expect(await screen.findByText('India')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new country/i })).toBeNull();
  });

  test('payment modes show where each may be used (D101)', async () => {
    const cash = {
      id: 2,
      name: 'Cash',
      code: 'CASH',
      allowOnline: false,
      allowOffline: true,
      description: 'Physical cash payment.',
      isActive: true,
      rowVersion: 'AAAA',
    };
    const urls = show({ isPlatformAdmin: true, permissions: {}, tenantWide: true }, 'payment-modes', cash);
    expect(await screen.findByText('Physical cash payment.')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Online' })).toBeInTheDocument();
    expect(screen.getAllByText('Yes')).toHaveLength(1); // offline only
    expect(urls[0]).toContain('/platform/masters/payment-modes');
  });

  test('the five lists of D101 are here and no longer among a company’s own', () => {
    const moved = [
      'cinema-tiers',
      'cinema-grades',
      'cinema-territories',
      'film-territories',
      'payment-modes',
    ];
    expect(SHARED_LISTS.map((l) => l.key)).toEqual(expect.arrayContaining(moved));
    const own = SIMPLE_MASTERS.map((l) => l.key);
    for (const key of [...moved, 'regions', 'cinema-ratings']) expect(own).not.toContain(key);
  });
});
