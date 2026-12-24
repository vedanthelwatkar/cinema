// Seat blocks and layouts once shows exist: moved seats are confirmed before publishing, and blocking tells
// about booked and held seats.
import { afterEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { ApiError } from '../api/http';
import { LayoutDesigner } from './LayoutDesigner';
import { blockRefusal, heldText } from './seatBlocks';

afterEach(() => vi.unstubAllGlobals());

const conflict = (details: object) =>
  new ApiError(409, { error: { code: 'CONFLICT', message: 'Refused.', details, requestId: 'r' } });

test('booked seats are named with the start of their shows, in cinema time', () => {
  const err = conflict({
    reason: 'SEATS_BOOKED',
    seats: ['A1', 'A2'],
    shows: [{ id: 5, startsAtUtc: '2026-12-24T13:00:00.000Z' }],
  });
  expect(blockRefusal(err, 'Asia/Kolkata')).toMatch(
    /Already booked: A1, A2, for the shows of 24 Dec 2026, 18:30/,
  );
  expect(blockRefusal(conflict({ reason: 'OVERLAP', seats: ['A1'] }), 'Asia/Kolkata')).toBe(
    'Already blocked in this period: A1',
  );
  expect(blockRefusal(conflict({ reason: 'NO_LAYOUT' }), 'Asia/Kolkata')).toMatch(/^Refused\./);
});

test('held seats are listed by show', () => {
  expect(
    heldText([
      { showId: 5, seatLabel: 'A1' },
      { showId: 6, seatLabel: 'B1' },
      { showId: 5, seatLabel: 'A2' },
    ]),
  ).toBe('A1, A2 (show 5); B1 (show 6)');
});

const draft = {
  id: 9,
  screenId: 3,
  version: 2,
  status: 'DRAFT',
  isCurrent: false,
  grid: { rows: 1, cols: 2 },
  seatCount: 1,
  effectiveFrom: null,
  effectiveTo: null,
  usage: null,
  rowVersion: 'AAAAAAAAB9E=',
  seats: [
    {
      id: 1,
      row: 'A',
      number: 1,
      label: 'A1',
      x: 1,
      y: 0,
      seatCategoryId: 1,
      type: 'NORMAL',
      coupleGroup: null,
    },
  ],
};
/** Answers the publish calls one after the other. */
function serve(...answers: [number, unknown][]) {
  const sent: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (init.method === 'POST') {
        sent.push(JSON.parse(init.body as string));
        return json(...answers.shift()!);
      }
      return url.includes('/layouts?')
        ? json(200, { items: [draft], page: 1, pageSize: 100, total: 1 })
        : json(200, draft);
    }),
  );
  return sent;
}
const refused = (details: object): [number, unknown] => [
  409,
  { error: { code: 'CONFLICT', message: 'Refused.', details, requestId: 'r' } },
];
async function publish() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <LayoutDesigner
          screenId={3}
          categories={[{ id: 1, name: 'Classic', colorHex: '#1677FF', isActive: true }]}
          canEdit
          onScreenChanged={() => true}
        />
      </AntApp>
    </QueryClientProvider>,
  );
  await screen.findByText('Editing draft v2');
  await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
  await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
}

test('blocked seats that moved are checked first, then confirmed by exactly their labels', async () => {
  const moved = [{ label: 'A1', from: { x: 0, y: 0 }, to: { x: 1, y: 0 } }];
  const sent = serve(refused({ reason: 'BLOCKED_SEATS_MOVED', moved }), [
    200,
    { ...draft, status: 'PUBLISHED' },
  ]);
  await publish();
  const dialog = within(
    (await screen.findByText('Check the seats that moved')).closest<HTMLElement>('.ant-modal')!,
  );
  const row = dialog.getByRole('row', { name: /^A1/ });
  expect(row).toHaveTextContent('Grid row 1, column 1');
  expect(row).toHaveTextContent('Grid row 1, column 2');
  expect(sent).toEqual([{ rowVersion: draft.rowVersion }]);
  await userEvent.click(dialog.getByRole('button', { name: /publish/ }));
  await screen.findByText('Layout v2 published');
  expect(sent[1]).toEqual({ rowVersion: draft.rowVersion, confirmMovedBlocks: ['A1'] });
  await waitFor(() => expect(screen.queryByText('Check the seats that moved')).toBeNull());
});

test.each(['ACTIVE_BLOCKS', 'COUPLE_HALF_BLOCKED'])(
  'the seats of a refused publish are named (%s)',
  async (reason) => {
    serve(refused({ reason, seats: ['A4', 'A5'] }));
    await publish();
    expect(await screen.findByText(/Seats: A4, A5/)).toBeInTheDocument();
  },
);
