// The designer's versions (take back, grid size) and the seat-block tab (layout choice, bulk release).
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import type { ReactNode } from 'react';
import { blockableVersions, versionToday } from './seatBlocks';
import type { ScreenLayout } from '../api/generated/backoffice';
import { hasUnsaved } from '../lib/unsaved';
import { LayoutDesigner } from './LayoutDesigner';
import { SeatBlocksTab } from './SeatBlocksTab';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
afterEach(() => vi.unstubAllGlobals());

const TZ = 'Asia/Kolkata';
const CATS = [{ id: 1, name: 'Classic', colorHex: '#1677FF', isActive: true }];
const version = (o: Partial<ScreenLayout>): ScreenLayout => ({
  id: 1,
  screenId: 3,
  version: 1,
  status: 'PUBLISHED',
  isCurrent: false,
  grid: { rows: 2, cols: 3 },
  seatCount: 1,
  effectiveFrom: '2020-01-01',
  effectiveTo: '2098-12-31',
  publishedAtUtc: '2020-01-01T00:00:00.000Z',
  rowVersion: 'AAAAAAAAB9E=',
  createdAtUtc: '2020-01-01T00:00:00.000Z',
  updatedAtUtc: '2020-01-01T00:00:00.000Z',
  usage: 'IN_USE',
  ...o,
});
const inUse = version({});
const scheduled = version({
  id: 2,
  version: 2,
  isCurrent: true,
  effectiveFrom: '2099-01-01',
  effectiveTo: null,
  rowVersion: 'AAAAAAAAB9I=',
  usage: 'SCHEDULED',
});
const seat = (id: number) => ({
  id,
  row: 'A',
  number: 1,
  label: 'A1',
  x: 0,
  y: 0,
  seatCategoryId: 1,
  type: 'NORMAL',
  coupleGroup: null,
});
const block = (id: number, releasedAtUtc: string | null = null) => ({
  id,
  seatId: 11,
  seatLabel: `A${id}`,
  reason: 'BROKEN',
  note: null,
  fromUtc: '2026-12-01T00:00:00.000Z',
  toUtc: null as string | null,
  releasedAtUtc,
  carriedFromId: null as number | null,
});

function serve(posts: Record<string, unknown>, blocks: unknown[] = []) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ url, method, body: init.body ? JSON.parse(init.body as string) : undefined });
      const path = url.split('?')[0]!.replace('/api/admin/screens/3', '');
      const post = posts[path];
      if (method !== 'GET')
        return post instanceof Response ? post.clone() : path in posts ? json(200, post) : json(404, {});
      if (path === '/layouts')
        return json(200, { items: [scheduled, inUse], page: 1, pageSize: 100, total: 2 });
      if (path === '/layouts/1') return json(200, { ...inUse, seats: [seat(11)] });
      if (path === '/layouts/2') return json(200, { ...scheduled, seats: [seat(21)] });
      if (path === '/seat-blocks')
        return json(200, { items: blocks, page: 1, pageSize: 25, total: blocks.length });
      return json(404, {});
    }),
  );
  return calls;
}

const show = (el: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>{el}</AntApp>
    </QueryClientProvider>,
  );
/** A popconfirm's yes button (AntD labels it OK). */
const confirmPopup = async () => userEvent.click(await screen.findByRole('button', { name: 'OK' }));

describe('LayoutDesigner', () => {
  const designer = (o: { canEdit?: boolean; onScreenChanged?: (m: string) => boolean } = {}) =>
    show(
      <LayoutDesigner
        screenId={3}
        categories={CATS}
        canEdit={o.canEdit ?? true}
        onScreenChanged={o.onScreenChanged ?? (() => true)}
      />,
    );

  test('a version that has not started can be taken back; the screen page is told', async () => {
    const calls = serve({ '/layouts/2/unschedule': { ...scheduled, status: 'DRAFT', seats: [] } });
    const onScreenChanged = vi.fn(() => true);
    designer({ onScreenChanged });
    await userEvent.click(await screen.findByRole('button', { name: 'Take back v2' }));
    await confirmPopup();
    await waitFor(() => expect(onScreenChanged).toHaveBeenCalledTimes(1));
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/admin/screens/3/layouts/2/unschedule',
      body: { rowVersion: scheduled.rowVersion },
    });
  });

  test('B21: taking back drops the edits first, so the page does not ask about them', async () => {
    serve({ '/layouts/2/unschedule': { ...scheduled, status: 'DRAFT', seats: [] } });
    const onScreenChanged = vi.fn(() => !hasUnsaved());
    designer({ onScreenChanged });
    const cols = await screen.findByLabelText('Grid columns');
    await waitFor(() => expect(cols).toBeEnabled());
    await userEvent.clear(cols);
    await userEvent.type(cols, '12');
    await userEvent.tab();
    expect(hasUnsaved()).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Take back v2' }));
    await confirmPopup();
    await waitFor(() => expect(onScreenChanged).toHaveReturnedWith(true));
  });

  test('the grid size is taken when the field is left, not at each digit', async () => {
    serve({});
    designer();
    const cols = await screen.findByLabelText('Grid columns');
    await waitFor(() => expect(cols).toBeEnabled());
    const ask = vi.spyOn(window, 'confirm');
    await userEvent.clear(cols);
    await userEvent.type(cols, '12');
    expect(screen.getByRole('button', { name: /Save draft/ })).toBeDisabled();
    await userEvent.tab();
    expect(cols).toHaveValue('12');
    expect(screen.getByRole('button', { name: /Save draft/ })).toBeEnabled();
    expect(ask).not.toHaveBeenCalled(); // "1" on the way to "12" would have dropped seats
    ask.mockRestore();
  });

  test('without the edit permission the layout is a picture', async () => {
    serve({});
    designer({ canEdit: false });
    expect(await screen.findByRole('img', { name: 'Seat layout, 1 seats' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save draft|Publish|Take back/ })).not.toBeInTheDocument();
  });
});

describe('SeatBlocksTab', () => {
  const tab = (canEdit = true, canCreate = canEdit) =>
    show(
      <SeatBlocksTab screenId={3} timeZone={TZ} categories={CATS} canCreate={canCreate} canEdit={canEdit} />,
    );

  test('versions in use or scheduled are offered, oldest first', () => {
    const past = version({ id: 9, effectiveTo: '2020-12-31', usage: null });
    const draft = version({ id: 8, status: 'DRAFT', effectiveFrom: null, effectiveTo: null, usage: null });
    expect(blockableVersions([scheduled, draft, past, inUse]).map((v) => v.id)).toEqual([1, 2]);
    // The server decides, by the cinema's business day: at 02:00 a version that starts on this calendar
    // day is still scheduled, and the one before it is the version in use.
    const from = new Date().toISOString().slice(0, 10);
    const tonight = version({
      id: 3,
      version: 3,
      effectiveFrom: from,
      effectiveTo: null,
      usage: 'SCHEDULED',
    });
    expect(versionToday(blockableVersions([tonight, inUse]))?.id).toBe(1);
    // both in use on the day one replaces the other: the higher one
    expect(versionToday(blockableVersions([inUse, version({ id: 4, version: 4 })]))?.id).toBe(4);
    expect(versionToday([scheduled])?.id).toBe(2);
    expect(versionToday([])).toBeUndefined();
  });

  test("opens on the version in use, names its last day, and can switch to the scheduled one's seats", async () => {
    const calls = serve({});
    tab();
    expect(await screen.findByText(/last day is 2098-12-31/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/layouts/1'))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/layouts/2'))).toBe(false);
    await userEvent.click(screen.getByRole('combobox', { name: 'Layout version' }));
    await userEvent.click(await screen.findByText('v2 · from 2099-01-01'));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/layouts/2'))).toBe(true));
    expect(screen.queryByText(/last day is/)).not.toBeInTheDocument();
  });

  test('several blocks are released in one request; released ones cannot be picked', async () => {
    const calls = serve({ '/seat-blocks/release': { released: 2 } }, [
      block(5),
      block(6),
      block(7, '2026-12-02T00:00:00.000Z'),
    ]);
    tab();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select A5' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select A6' }));
    expect(screen.getByRole('checkbox', { name: 'Select A7' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Release 2 selected' }));
    await confirmPopup();
    expect(await screen.findByText('2 seat block(s) released')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/admin/screens/3/seat-blocks/release',
      body: { blockIds: [5, 6] },
    });
    expect(screen.queryByRole('button', { name: /selected/ })).not.toBeInTheDocument();
  });

  test('blocks that cannot be released any more leave the selection, so the rest can be', async () => {
    const error = { code: 'CONFLICT', message: 'Gone', details: { reason: 'RELEASED', blockIds: [6] } };
    serve({ '/seat-blocks/release': json(409, { error }) }, [block(5), block(6)]);
    tab();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select A5' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select A6' }));
    await userEvent.click(screen.getByRole('button', { name: 'Release 2 selected' }));
    await confirmPopup();
    expect(await screen.findByRole('button', { name: 'Release 1 selected' })).toBeInTheDocument();
  });

  test('a block that is over cannot be released; a copy on a later version says so', async () => {
    serve({}, [
      { ...block(5), toUtc: '2026-12-02T00:00:00.000Z' },
      { ...block(6), toUtc: '2098-12-02T00:00:00.000Z', carriedFromId: 5 },
    ]);
    tab();
    const over = (await screen.findByText('A5')).closest('tr')!;
    expect(within(over).getByRole('checkbox')).toBeDisabled();
    expect(within(over).queryByRole('button', { name: 'Release' })).not.toBeInTheDocument();
    expect(within(over).queryByText('Carried over')).not.toBeInTheDocument();
    const copy = screen.getByText('A6').closest('tr')!;
    expect(within(copy).getByText('Carried over')).toBeInTheDocument();
    expect(within(copy).getByRole('button', { name: 'Release' })).toBeInTheDocument();
  });

  test('after blocking, the same labels in shows on another layout are named', async () => {
    serve({
      '/seat-blocks': {
        items: [block(5)],
        heldSeats: [],
        otherLayouts: [{ screenLayoutId: 2, version: 2, seatLabels: ['A1', 'A2'] }],
      },
    });
    tab();
    fireEvent.keyDown(await screen.findByRole('application'), { key: ' ' });
    const [start, end] = document.querySelectorAll<HTMLInputElement>('.ant-picker-range input');
    const day = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
    for (const [input, time] of [
      [start!, '10:00'],
      [end!, '12:00'],
    ] as const) {
      await userEvent.click(input);
      fireEvent.change(input, { target: { value: `${day} ${time}` } });
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    await userEvent.click(screen.getByRole('button', { name: 'Block 1 seat' }));
    expect(await screen.findByText(/still on sale, or already sold, in shows/)).toBeInTheDocument();
    expect(screen.getByText(/v2: A1, A2/)).toBeInTheDocument();
  });

  test('box office sees the blocks and their history, with nothing to change', async () => {
    serve({}, [block(5)]);
    tab(false);
    const row = (await screen.findByText('A5')).closest('tr')!;
    expect(within(row).getByRole('button', { name: 'History' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Release' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Block/ })).not.toBeInTheDocument();
  });
});
