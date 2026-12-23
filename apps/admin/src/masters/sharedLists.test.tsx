import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import type { Me } from '../api/generated/backoffice';
import { MasterListPage } from './MasterListPage';
import { SHARED_LISTS } from './sharedLists';

const india = { id: 3, name: 'India', iso2: 'IN', phoneCode: '+91', isActive: true, rowVersion: 'AAAA' };
const page = (items: unknown[]) =>
  new Response(JSON.stringify({ items, total: items.length, page: 1, pageSize: 25 }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function show(me: Partial<Me>) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return page([india]);
    }),
  );
  useAuth.setState({ me: me as Me });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <AntApp>
          <MasterListPage resource={SHARED_LISTS[0]!} />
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
});
