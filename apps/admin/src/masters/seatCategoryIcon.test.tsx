import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import { MASTERS_MENU } from './resources';
import { MasterListPage } from './MasterListPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuth.setState({ me: null });
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

// N7: the icon endpoints answer only { iconSha256, rowVersion }.
test('removing the icon keeps the open record; the next save goes to it with the new rowVersion', async () => {
  const resource = MASTERS_MENU.find((m) => m.key === 'seat-categories')!;
  const row = {
    id: 7,
    name: 'Gold',
    code: 'GOLD',
    colorHex: '#ffcc00',
    sortOrder: 0,
    showOnline: true,
    iconSha256: 'a'.repeat(64),
    isActive: true,
    rowVersion: 'rv1',
  };
  Object.assign(URL, { createObjectURL: () => 'blob:icon', revokeObjectURL: () => {} });
  const puts: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'DELETE') return json({ iconSha256: null, rowVersion: 'rv2' });
      if (init.method === 'PUT') {
        puts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return json({ ...row, iconSha256: null, rowVersion: 'rv3' });
      }
      if (url.endsWith('/icon')) return new Response('img', { status: 200 });
      if (/seat-categories\/7$/.test(url)) return json(row);
      return json({ items: [row], page: 1, pageSize: 25, total: 1 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <MemoryRouter>
          <MasterListPage resource={resource} />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await userEvent.click(await screen.findByRole('button', { name: /Remove/ }));
  await screen.findByText(/removed/i);
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.url).toMatch(/seat-categories\/7$/);
  expect(puts[0]!.body).toMatchObject({ name: 'Gold', rowVersion: 'rv2' });
});

test('staff limited to some cinemas see the icon but cannot change it', async () => {
  const resource = MASTERS_MENU.find((m) => m.key === 'seat-categories')!;
  const row = {
    id: 7,
    name: 'Gold',
    code: 'GOLD',
    iconSha256: 'a'.repeat(64),
    isActive: true,
    rowVersion: 'r',
  };
  Object.assign(URL, { createObjectURL: () => 'blob:icon', revokeObjectURL: () => {} });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('/icon')
        ? new Response('img', { status: 200 })
        : json({ items: [row], page: 1, pageSize: 25, total: 1 }),
    ),
  );
  useAuth.setState({
    me: { permissions: { Masters: ['read', 'create', 'edit'] }, tenantWide: false } as never,
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <MemoryRouter>
          <MasterListPage resource={resource} />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'View' }));
  expect(await screen.findByAltText('Seat icon')).toBeInTheDocument();
  for (const name of [/Remove/, /Replace/, 'Save', 'New seat category'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
});

// B7: a static message lives outside the page, without its theme, and its timer outlives a test.
test('no screen uses the static message, notification or Modal calls of antd', () => {
  const sources = import.meta.glob('../**/*.tsx', { query: '?raw', import: 'default', eager: true });
  const bad = Object.entries(sources)
    .filter(([file]) => !file.includes('.test.'))
    .filter(([, text]) =>
      /import \{[^}]*\b(message|notification)\b[^}]*\} from 'antd'|\bModal\.(confirm|info|success|error|warning)\(/.test(
        String(text),
      ),
    )
    .map(([file]) => file);
  expect(bad).toEqual([]);
});
