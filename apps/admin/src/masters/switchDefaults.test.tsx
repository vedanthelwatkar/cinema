// F13: an untouched switch on a new record is sent as the server's default, not as false. A new
// seat category used to be saved as "not sold online".
import { afterEach, expect, test, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import { MasterListPage } from './MasterListPage';
import { newRecordValues, toBody } from './fields';
import { allFields, CINEMAS, MASTERS_MENU, MOVIES, PEOPLE, SCREENS, DISTRIBUTORS } from './resources';

afterEach(() => {
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

const seatCategories = MASTERS_MENU.find((m) => m.key === 'seat-categories')!;

test('every switch of every master states the server default', () => {
  const resources = [...MASTERS_MENU, CINEMAS, SCREENS, DISTRIBUTORS, PEOPLE, MOVIES];
  const missing = resources.flatMap((r) =>
    allFields(r.groups)
      .filter((f) => f.kind === 'switch' && f.defaultValue === undefined)
      .map((f) => `${r.key}.${f.name}`),
  );
  expect(missing).toEqual([]);
});

test('a new seat category, switch untouched, is sold online', () => {
  const fields = allFields(seatCategories.groups);
  expect(newRecordValues(fields)).toMatchObject({ showOnline: true });
  expect(toBody({ name: 'Gold' }, fields)).toMatchObject({ showOnline: true });
  // An explicit off stays off.
  expect(toBody({ name: 'Gold', showOnline: false }, fields)).toMatchObject({ showOnline: false });
});

test('the new seat category form opens with "Show online" on', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ items: [], page: 1, pageSize: 25, total: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <MemoryRouter initialEntries={['/masters/seat-categories']}>
          <Routes>
            <Route path="/masters/seat-categories" element={<MasterListPage resource={seatCategories} />} />
          </Routes>
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'New seat category' }));
  const drawer = await screen.findByRole('dialog');
  expect(within(drawer).getByRole('switch', { name: 'Show online' })).toBeChecked();
});
