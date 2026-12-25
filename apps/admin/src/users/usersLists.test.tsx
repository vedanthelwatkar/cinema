import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import { useAuth } from '../auth/store';
import { UsersPage } from './UsersPage';
import { listAll, objectKey, refs } from '../masters/resources';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

const user = {
  id: 5,
  name: 'Asha',
  email: 'asha@x.test',
  mobile: null,
  status: 'ACTIVE',
  roles: [],
  cinemaIds: [],
  lastLoginAtUtc: '2026-12-24T13:00:00.000Z',
  lockedUntilUtc: null,
  rowVersion: 'AAAAAAAAB9E=',
  createdAtUtc: '2026-12-01T00:00:00.000Z',
  updatedAtUtc: '2026-12-01T00:00:00.000Z',
};

describe('UsersPage (A86)', () => {
  test('sign-in times are IST, and the drawer cannot be saved before the user has loaded', async () => {
    let answerUser!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/admin/users?'))
          return json(200, { items: [user], page: 1, pageSize: 25, total: 1 });
        if (url === '/api/admin/users/5') {
          await new Promise<void>((r) => (answerUser = r));
          return json(200, user);
        }
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AntApp>
          <MemoryRouter initialEntries={['/users']}>
            <UsersPage />
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('24 Dec 2026, 18:30 IST')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(answerUser).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    answerUser();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  });
});

test('B21: staff who only read users see the roles without asking for the assignable ones (403)', async () => {
  useAuth.setState({ me: { id: 1, permissions: { Users: ['read'] }, tenantWide: false } as never });
  const urls: string[] = [];
  const held = { ...user, roles: [{ id: 3, name: 'box_office', isSystem: true }] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(url);
      return url === '/api/admin/users/5'
        ? json(200, held)
        : json(200, { items: [held], page: 1, pageSize: 25, total: 1 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <MemoryRouter>
          <UsersPage />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
  await userEvent.click(await screen.findByRole('tab', { name: 'Roles' }));
  expect(await screen.findByRole('checkbox', { name: /box_office/ })).toBeDisabled();
  expect(urls.filter((u) => u.includes('assignable'))).toEqual([]);
});

describe('reference lists (A7.5, R23)', () => {
  test('listAll reads every page, not only the first 100 rows', async () => {
    const list = vi.fn(async (p: { page: number }) => ({
      data: {
        items: Array.from({ length: p.page < 3 ? 100 : 20 }, (_, i) => ({ id: (p.page - 1) * 100 + i + 1 })),
        total: 220,
        page: p.page,
        pageSize: 100,
      },
    }));
    const rows = await listAll(list as never);
    expect(rows).toHaveLength(220);
    expect(list).toHaveBeenCalledTimes(3);
  });

  test('two reference sources never share a cache key', () => {
    expect(objectKey(refs.cinema)).not.toBe(objectKey(refs.company));
    expect(objectKey(refs.cinema)).toBe(objectKey(refs.cinema));
  });
});
