import { afterEach, describe, expect, test, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import {
  applyTool,
  autoRowLabel,
  emptyLayout,
  errorsByCell,
  fromSeats,
  insertColumn,
  insertRow,
  key,
  MAX_SEATS,
  pairSeats,
  rect,
  resize,
  rowLabelMap,
  setRowLabel,
  toRequest,
} from './layoutModel';
import type { Layout } from './layoutModel';
import { LayoutDesigner } from './LayoutDesigner';
import { formatDateTime, utcToZoned, zonedToUtc } from '../lib/time';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

/** rows × cols block of seats starting at (x0, y0), category 1. */
function block(l: Layout, x0: number, y0: number, cols: number, rows: number): Layout {
  return applyTool(l, 'seat', rect([x0, y0], [x0 + cols - 1, y0 + rows - 1]), 1);
}

describe('layout model', () => {
  test('row labels: A..Z, AA..; custom labels win and auto labels skip them', () => {
    expect([0, 25, 26, 27, 701, 702].map(autoRowLabel)).toEqual(['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA']);
    let l = block(emptyLayout(10, 10), 0, 1, 3, 3); // grid rows 1..3
    expect([...rowLabelMap(l)]).toEqual([
      [1, 'A'],
      [2, 'B'],
      [3, 'C'],
    ]);
    l = setRowLabel(l, 1, 'b');
    expect([...rowLabelMap(l)]).toEqual([
      [1, 'B'],
      [2, 'A'],
      [3, 'C'],
    ]);
  });

  test('numbers skip gaps and follow the direction; labels are row + number', () => {
    let l = emptyLayout(5, 10);
    l = applyTool(l, 'seat', [key(0, 0), key(1, 0), key(4, 0), key(5, 0)], 7);
    expect(toRequest(l).seats.map((s) => s.label)).toEqual(['A1', 'A2', 'A3', 'A4']);
    l = { ...l, direction: 'rtl' };
    const { seats, order } = toRequest(l);
    expect(seats.map((s) => [s.x, s.number])).toEqual([
      [0, 4],
      [1, 3],
      [4, 2],
      [5, 1],
    ]);
    expect(order).toEqual(['0,0', '1,0', '4,0', '5,0']);
    expect(seats[0]).toMatchObject({ row: 'A', y: 0, seatCategoryId: 7, type: 'NORMAL', coupleGroup: null });
  });

  test('couples pair with the right neighbour; erasing one frees the partner', () => {
    let l = block(emptyLayout(5, 10), 0, 0, 4, 1);
    l = pairSeats(l, [key(0, 0), key(2, 0)]);
    expect(toRequest(l).seats.map((s) => [s.type, s.coupleGroup])).toEqual([
      ['COUPLE', 1],
      ['COUPLE', 1],
      ['COUPLE', 2],
      ['COUPLE', 2],
    ]);
    l = applyTool(l, 'erase', [key(1, 0)], null);
    expect(l.cells.get(key(0, 0))).toMatchObject({ type: 'NORMAL', pair: null });
    // Group numbers in the request are renumbered 1..n.
    expect(
      toRequest(l)
        .seats.filter((s) => s.type === 'COUPLE')
        .map((s) => s.coupleGroup),
    ).toEqual([1, 1]);
    // Pairs share a category: painting one seat paints its partner.
    let c = pairSeats(block(emptyLayout(2, 2), 0, 0, 2, 1), [key(0, 0)]);
    c = applyTool(c, 'paint', [key(1, 0)], 5);
    expect([...c.cells.values()].map((x) => x.seatCategoryId)).toEqual([5, 5]);
    // A seat without a right neighbour can't start a pair.
    expect(pairSeats(l, [key(3, 0)])).toBe(l);
  });

  test('A90: an aisle inserted between a couple breaks the pair instead of splitting it', () => {
    let l = pairSeats(block(emptyLayout(5, 10), 0, 0, 4, 1), [key(0, 0), key(2, 0)]);
    l = insertColumn(l, 1); // between seats 0 and 1 (pair 1)
    expect(l.cells.get(key(0, 0))).toMatchObject({ type: 'NORMAL', pair: null });
    expect(l.cells.get(key(2, 0))).toMatchObject({ type: 'NORMAL', pair: null });
    // pair 2 (now at 3 and 4) is untouched
    expect(l.cells.get(key(3, 0))).toMatchObject({ type: 'COUPLE' });
    expect(l.cells.get(key(4, 0))).toMatchObject({ type: 'COUPLE' });
  });

  test('wheelchair / paint / unchanged tools return the same object (no re-render)', () => {
    const l = block(emptyLayout(3, 3), 0, 0, 2, 1);
    const w = applyTool(l, 'wheelchair', [key(0, 0)], null);
    expect(w.cells.get(key(0, 0))?.type).toBe('WHEELCHAIR');
    expect(applyTool(w, 'wheelchair', [key(0, 0)], null)).toBe(w);
    expect(applyTool(l, 'paint', [key(0, 0)], 1)).toBe(l);
    expect(applyTool(l, 'paint', [key(0, 0)], 2).cells.get(key(0, 0))?.seatCategoryId).toBe(2);
    expect(applyTool(l, 'seat', [key(2, 2)], null)).toBe(l); // no category chosen
  });

  test('aisles shift seats; resize drops seats outside', () => {
    let l = block(emptyLayout(3, 4), 0, 0, 4, 1);
    l = insertColumn(l, 2);
    expect([...l.cells.keys()].sort()).toEqual(['0,0', '1,0', '3,0', '4,0']);
    expect(l.cols).toBe(5);
    l = setRowLabel(l, 0, 'K');
    l = insertRow(l, 0);
    expect(l.rowLabels.get(1)).toBe('K');
    expect(l.cells.has(key(0, 1))).toBe(true);
    const small = resize(l, 2, 2);
    expect(small.cells.size).toBe(2);
  });

  test('saved seats round-trip: direction and custom row labels are recovered', () => {
    const seats = [
      {
        id: 1,
        row: 'A',
        number: 2,
        label: 'A2',
        x: 0,
        y: 0,
        seatCategoryId: 1,
        type: 'NORMAL' as const,
        coupleGroup: null,
      },
      {
        id: 2,
        row: 'A',
        number: 1,
        label: 'A1',
        x: 1,
        y: 0,
        seatCategoryId: 1,
        type: 'NORMAL' as const,
        coupleGroup: null,
      },
      {
        id: 3,
        row: 'P',
        number: 1,
        label: 'P1',
        x: 0,
        y: 2,
        seatCategoryId: 2,
        type: 'COUPLE' as const,
        coupleGroup: 4,
      },
      {
        id: 4,
        row: 'P',
        number: 2,
        label: 'P2',
        x: 1,
        y: 2,
        seatCategoryId: 2,
        type: 'COUPLE' as const,
        coupleGroup: 4,
      },
    ];
    const l = fromSeats({ rows: 3, cols: 2 }, seats);
    expect(l.direction).toBe('rtl');
    // Every saved row keeps its own label (F2), so erasing one never re-letters another.
    expect([...l.rowLabels]).toEqual([
      [0, 'A'],
      [2, 'P'],
    ]);
    expect(toRequest(l).seats.map((s) => s.label)).toEqual(['A2', 'A1', 'P1', 'P2']);
  });

  test('server 400 details land on the cells through the request order', () => {
    const order = ['3,0', '4,0', '0,1'];
    const m = errorsByCell(
      [
        { path: 'body.seats.1.label', message: 'duplicates seat 0' },
        { path: 'body.seats.2.seatCategoryId', message: 'does not exist or is inactive' },
        { path: 'body.grid.rows', message: 'too big' },
        { path: 'body.seats.9.x', message: 'out of range index ignored' },
      ],
      order,
    );
    expect([...m]).toEqual([
      ['4,0', [{ field: 'label', message: 'duplicates seat 0' }]],
      ['0,1', [{ field: 'seatCategoryId', message: 'does not exist or is inactive' }]],
    ]);
  });

  test(`1,000 seats: build, edit and serialise stay well under a frame budget`, () => {
    // 25 rows × 40 seats with a centre aisle → 1,000 seats on a 26 × 41 grid.
    const t0 = performance.now();
    let l = emptyLayout(26, 41);
    l = block(l, 0, 0, 20, 25);
    l = block(l, 21, 0, 20, 25);
    const built = performance.now() - t0;
    expect(l.cells.size).toBe(MAX_SEATS);
    // Seats past the limit are refused.
    expect(applyTool(l, 'seat', [key(20, 25)], 1)).toBe(l);

    const t1 = performance.now();
    const painted = applyTool(l, 'paint', rect([0, 0], [40, 4]), 2);
    const paint = performance.now() - t1;

    const t2 = performance.now();
    const { seats } = toRequest(painted);
    const serialise = performance.now() - t2;
    expect(seats).toHaveLength(1000);
    expect(new Set(seats.map((s) => s.label)).size).toBe(1000);
    expect(seats.filter((s) => s.seatCategoryId === 2)).toHaveLength(200);

    // One drag-paint or one save serialisation of a full hall: < 50 ms even on a slow CI box
    // (typically ~1–5 ms). The canvas reports its own draw time in the designer.
    expect(paint).toBeLessThan(50);
    expect(serialise).toBeLessThan(50);
    expect(built).toBeLessThan(200);
  });
});

describe('cinema time zone', () => {
  test('wall time in the cinema zone ↔ UTC', () => {
    expect(zonedToUtc('2026-12-24T18:30', 'Asia/Kolkata')).toBe('2026-12-24T13:00:00.000Z');
    expect(zonedToUtc('2026-12-24 18:30', 'UTC')).toBe('2026-12-24T18:30:00.000Z');
    // DST: 09:00 New York is 14:00 UTC in winter and 13:00 UTC in summer.
    expect(zonedToUtc('2026-01-15T09:00', 'America/New_York')).toBe('2026-01-15T14:00:00.000Z');
    expect(zonedToUtc('2026-07-15T09:00', 'America/New_York')).toBe('2026-07-15T13:00:00.000Z');
    expect(utcToZoned('2026-12-24T13:00:00.000Z', 'Asia/Kolkata')).toBe('2026-12-24T18:30');
    expect(formatDateTime('2026-12-24T13:00:00.000Z', 'Asia/Kolkata')).toContain('18:30');
    expect(formatDateTime(null, 'Asia/Kolkata')).toBe('');
  });
});

describe('LayoutDesigner', () => {
  const cats = [
    { id: 1, name: 'Classic', colorHex: '#1677FF', isActive: true },
    { id: 2, name: 'Old', colorHex: '#999999', isActive: false },
  ];
  const draft = {
    id: 9,
    screenId: 3,
    version: 2,
    status: 'DRAFT',
    isCurrent: false,
    grid: { rows: 2, cols: 3 },
    seatCount: 2,
    publishedAtUtc: null,
    rowVersion: 'AAAAAAAAB9E=',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    updatedAtUtc: '2026-12-01T00:00:00.000Z',
    seats: [
      {
        id: 11,
        row: 'A',
        number: 1,
        label: 'A1',
        x: 0,
        y: 0,
        seatCategoryId: 1,
        type: 'NORMAL',
        coupleGroup: null,
      },
      {
        id: 12,
        row: 'A',
        number: 2,
        label: 'A2',
        x: 1,
        y: 0,
        seatCategoryId: 2,
        type: 'NORMAL',
        coupleGroup: null,
      },
    ],
  };

  test('F2: before publishing, lists the seats whose label changes against the version in use', async () => {
    const inUse = {
      ...draft,
      id: 8,
      version: 1,
      status: 'PUBLISHED',
      isCurrent: true,
      seats: [draft.seats[0], { ...draft.seats[1], number: 5, label: 'A5' }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/admin/screens/3/layouts?'))
          return json(200, {
            items: [draft, inUse].map((v) => ({ ...v, seats: undefined })),
            page: 1,
            pageSize: 100,
            total: 2,
          });
        if (url === '/api/admin/screens/3/layouts/9') return json(200, draft);
        if (url === '/api/admin/screens/3/layouts/8') return json(200, inUse);
        return json(404, { error: { code: 'NOT_FOUND', message: 'x' } });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AntApp>
          <MemoryRouter>
            <LayoutDesigner
              screenId={3}
              categories={cats}
              timeZone="Asia/Kolkata"
              canEdit
              onScreenChanged={() => false}
            />
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Editing draft v2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Publish/ }));
    const list = await screen.findByRole('alert', { name: 'Seat labels that change' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['A5 → A2']);
  });

  test('F2: a typed seat number counts once, when the field is left; a refused one changes nothing', async () => {
    const seats = [
      { ...draft.seats[0], number: 17, label: 'A17' },
      { ...draft.seats[1], number: 15, label: 'A15' },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.startsWith('/api/admin/screens/3/layouts?')
          ? json(200, { items: [{ ...draft, seats: undefined }], page: 1, pageSize: 100, total: 1 })
          : json(200, { ...draft, seats }),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AntApp>
          <MemoryRouter>
            <LayoutDesigner
              screenId={3}
              categories={cats}
              timeZone="Asia/Kolkata"
              canEdit
              onScreenChanged={() => false}
            />
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Editing draft v2')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Seat number'));
    screen.getByRole('application', { name: /^Seat layout/ }).focus();
    await userEvent.keyboard('{Enter}'); // the first cell: A17
    const field = screen.getByRole('textbox', { name: 'Seat number' });

    // "15" is taken; on the way there "1" is free and must not stick.
    await userEvent.clear(field);
    await userEvent.type(field, '15');
    expect(screen.getByText('Seat A17')).toBeInTheDocument();
    await userEvent.tab();
    expect(await screen.findByText('A15 already has number 15 in this row.')).toBeInTheDocument();
    expect(screen.getByText('Seat A17')).toBeInTheDocument();
    expect(field).toHaveValue('17');
    expect(screen.getByRole('button', { name: /Save draft/ })).toBeDisabled();

    await userEvent.clear(field);
    await userEvent.type(field, '18{Enter}');
    expect(await screen.findByText('Seat A18')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save draft/ })).toBeEnabled();

    // N3: out of range is refused with a message, never cut to another number.
    await userEvent.clear(field);
    await userEvent.type(field, '1000{Enter}');
    expect(await screen.findByText('Use a whole number from 1 to 999.')).toBeInTheDocument();
    expect(screen.getByText('Seat A18')).toBeInTheDocument();
    const cols = screen.getByRole('textbox', { name: 'Grid columns' });
    const before = (cols as HTMLInputElement).value;
    await userEvent.clear(cols);
    await userEvent.type(cols, '120');
    await userEvent.tab();
    expect(await screen.findByText('Grid columns: Use a whole number from 1 to 100.')).toBeInTheDocument();
    expect(cols).toHaveValue(before);

    // N12: Undo brings the seat back with the number it had.
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Seat A17')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
  });

  test('loads the draft, saves with its rowVersion, and shows 400 details on the seats', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body as string | undefined });
        if (method === 'GET' && url.startsWith('/api/admin/screens/3/layouts?'))
          return json(200, { items: [{ ...draft, seats: undefined }], page: 1, pageSize: 100, total: 1 });
        if (method === 'GET' && url === '/api/admin/screens/3/layouts/9') return json(200, draft);
        if (method === 'PUT' && url === '/api/admin/screens/3/layouts/draft')
          return json(400, {
            error: {
              code: 'VALIDATION_FAILED',
              message: 'Request validation failed.',
              details: [{ path: 'body.seats.1.seatCategoryId', message: 'does not exist or is inactive' }],
            },
          });
        return json(404, { error: { code: 'NOT_FOUND', message: 'x' } });
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AntApp>
          <MemoryRouter>
            <LayoutDesigner
              screenId={3}
              categories={cats}
              timeZone="Asia/Kolkata"
              canEdit
              onScreenChanged={() => false}
            />
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Editing draft v2')).toBeInTheDocument();
    expect(screen.getByRole('application', { name: /^Seat layout, 2 seats/ })).toBeInTheDocument();
    // Publish is allowed for a saved, unchanged draft; Save needs a change first.
    expect(screen.getByRole('button', { name: /Save draft/ })).toBeDisabled();

    // The direction alone renames no saved seat (F2); Renumber applies it → dirty → save.
    await userEvent.click(screen.getByRole('combobox', { name: 'Numbering' }));
    await userEvent.click(await screen.findByText('Numbers right → left'));
    await userEvent.click(screen.getByRole('button', { name: 'Renumber' }));
    await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(screen.getByRole('button', { name: /Publish/ })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: /Save draft/ }));

    const alert = await screen.findByText(/The server refused the last save: 1 seat\(s\) marked in red/);
    expect(alert).toBeInTheDocument();
    // Right-to-left: the seat at x=1 is A1 now; the error names it.
    const box = alert.closest('.ant-alert')! as HTMLElement;
    expect(within(box).getByText('A1 seatCategoryId: does not exist or is inactive')).toBeInTheDocument();
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(JSON.parse(put.body!)).toMatchObject({
      rowVersion: 'AAAAAAAAB9E=',
      grid: { rows: 2, cols: 3 },
      seats: [
        { label: 'A2', x: 0, seatCategoryId: 1 },
        { label: 'A1', x: 1, seatCategoryId: 2 },
      ],
    });
    expect(screen.getByTestId('draw-timing')).toBeInTheDocument();
  });
});
