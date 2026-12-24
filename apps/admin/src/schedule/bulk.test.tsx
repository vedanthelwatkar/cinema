import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Show } from '../api/generated/backoffice';
import { useAuth } from '../auth/store';
import { refuse, renderSchedule, show, stubServer } from '../test/scheduleServer';
import type { Call } from '../test/scheduleServer';
import { copyAll, openAll } from './bulk';
import { daysBetween } from './dates';

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
const some = (n: number): Show[] => Array.from({ length: n }, (_, i) => ({ ...show, id: i + 1 }));
type Body = { shows: { id: number }[]; dates: string[]; showIds: number[] };
const bodyOf = (c: Call) => c.body as unknown as Body;

describe('parts', () => {
  const allOpen = (c: Call): [number, unknown] => [
    200,
    { items: bodyOf(c).shows.map(({ id }) => ({ id, opened: true, error: null })) },
  ];

  test('more than 50 drafts are opened in several requests', async () => {
    const calls = stubServer([], (c) => (c.method === 'POST' ? allOpen(c) : undefined));
    const { items, error } = await openAll(some(120));
    expect(posts(calls).map((c) => bodyOf(c).shows.length)).toEqual([50, 50, 20]);
    expect(posts(calls)[0]!.body!.shows).toContainEqual({ id: 1, rowVersion: show.rowVersion });
    expect(items).toHaveLength(120);
    expect(error).toBeNull();
  });

  test('a part that fails keeps the answers so far and stops', async () => {
    let n = 0;
    const calls = stubServer([], (c) => {
      if (c.method !== 'POST') return undefined;
      n += 1;
      return n === 1 ? allOpen(c) : refuse(500, 'INTERNAL');
    });
    const { items, error } = await openAll(some(120));
    expect(posts(calls)).toHaveLength(2);
    expect(items).toHaveLength(50);
    expect(error).toBeInstanceOf(Error);
  });

  test('copies are split by date to stay within 200', async () => {
    const calls = stubServer([], (c) => (c.method === 'POST' ? [201, { items: [] }] : undefined));
    const dates = daysBetween('2026-12-25', '2026-12-31', 31)!;
    await copyAll({ kind: 'day', cinemaId: 1, fromDate: '2026-12-24' }, dates, some(60));
    expect(posts(calls).map((c) => bodyOf(c).dates.length)).toEqual([3, 3, 1]);
  });

  test('too much for one date is split by show, then by screen (D111)', async () => {
    const calls = stubServer([], (c) => (c.method === 'POST' ? [201, { items: [] }] : undefined));
    const sent = () => posts(calls).map((c) => c.body as { showIds?: number[]; screenIds?: number[] });
    const dates = ['2026-12-25'];
    // 40 shows to 6 screens = 240 copies
    const showIds = some(40).map((s) => s.id);
    await copyAll({ kind: 'shows', showIds, screenIds: [1, 2, 3, 4, 5, 6] }, dates, some(40));
    expect(sent().map((b) => [b.showIds!.length, b.screenIds!.length])).toEqual([
      [20, 6],
      [20, 6],
    ]);
    expect(sent().flatMap((b) => b.showIds)).toEqual(showIds);
    calls.length = 0;
    const day = some(240).map((s) => ({ ...s, screenId: (s.id % 4) + 1 }));
    await copyAll({ kind: 'day', cinemaId: 1, fromDate: '2026-12-24' }, dates, day);
    expect(sent().map((b) => b.screenIds!.length)).toEqual([2, 2]);
    expect(new Set(sent().flatMap((b) => b.screenIds))).toEqual(new Set([1, 2, 3, 4]));
  });

  test('a range of dates is real, in order and not too long', () => {
    expect(daysBetween('2026-12-31', '2027-01-01', 31)).toEqual(['2026-12-31', '2027-01-01']);
    expect(daysBetween('2027-01-01', '2026-12-31', 31)).toBeNull();
    expect(daysBetween('2026-12-01', '2027-01-01', 31)).toBeNull();
    expect(daysBetween('', '2027-01-01', 31)).toBeNull();
  });
});

test('drafts are picked and opened together; the refused one says why and stays picked', async () => {
  const shows = [
    show,
    { ...show, id: 6, movieTitle: 'Second', screenId: 12, screenName: 'Screen 2' },
    { ...show, id: 7, movieTitle: 'Selling', status: 'OPEN' as const, screenId: 12, screenName: 'Screen 2' },
  ];
  const calls = stubServer(shows, (c) =>
    c.path === '/api/admin/shows/open'
      ? [
          200,
          {
            items: [
              { id: 5, opened: true, error: null },
              {
                id: 6,
                opened: false,
                error: {
                  code: 'UNPROCESSABLE',
                  message: 'Every seat category needs a price above 0.',
                  details: {
                    reason: 'PRICES_MISSING',
                    column: 'pricePaise',
                    categories: [{ seatCategoryId: 21, name: 'Gold' }],
                  },
                },
              },
            ],
          },
        ]
      : undefined,
  );
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Select shows' }));
  const film = screen.getByRole('button', { name: /^The Film, 18:30/ });
  // picking a show does not open it
  await userEvent.click(film);
  expect(film).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByRole('dialog')).toBeNull();
  await userEvent.click(film);
  expect(film).toHaveAttribute('aria-pressed', 'false');
  await userEvent.click(screen.getByRole('button', { name: 'Select all drafts' }));
  expect(screen.getByText('2 selected')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Open 2 drafts for sale' }));

  const result = within(await screen.findByRole('dialog'));
  expect(result.getByText('Opened: 1. Not opened: 1.')).toBeInTheDocument();
  expect(result.getByRole('row', { name: /^Second/ })).toHaveTextContent('Gold: Needs a price above 0');
  expect(posts(calls)[0]!.body).toEqual({
    shows: [
      { id: 5, rowVersion: show.rowVersion },
      { id: 6, rowVersion: show.rowVersion },
    ],
  });
  expect(screen.getByText('1 selected')).toBeInTheDocument();
});

test('one show is copied to ticked dates, other screens and another time; the result lists both kinds', async () => {
  const copied = { sourceShowId: 5, screenId: 12, time: '21:00' };
  const calls = stubServer([show], (c) =>
    c.path === '/api/admin/shows/copy'
      ? [
          201,
          {
            items: [
              { ...copied, businessDate: '2026-12-25', id: 50, error: null },
              {
                ...copied,
                businessDate: '2026-12-27',
                id: null,
                error: {
                  code: 'SHOW_OVERLAP',
                  message: 'Another show is on this screen at that time.',
                  details: {
                    shows: [
                      {
                        id: 9,
                        movieTitle: 'Other Film',
                        startsAtUtc: '2026-12-27T14:00:00.000Z',
                        endsAtUtc: '2026-12-27T16:00:00.000Z',
                        cleaningMinutes: 20,
                      },
                    ],
                  },
                },
              },
            ],
          },
        ]
      : undefined,
  );
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: /^The Film, 18:30/ }));
  await userEvent.click(await screen.findByRole('button', { name: 'Copy' }));
  const dialog = within(
    (await screen.findByText('Copy The Film, 18:30')).closest<HTMLElement>('.ant-modal')!,
  );
  expect(dialog.getByLabelText('First date')).toHaveValue('2026-12-25');
  fireEvent.change(dialog.getByLabelText('Last date'), { target: { value: '2026-12-27' } });
  await userEvent.click(dialog.getByRole('checkbox', { name: /26 Dec/ }));
  fireEvent.mouseDown(dialog.getByLabelText('To these screens'));
  await userEvent.click(await screen.findByText('Screen 2', { selector: '.ant-select-item-option-content' }));
  fireEvent.change(dialog.getByLabelText('New start time'), { target: { value: '21:00' } });
  await userEvent.click(dialog.getByRole('button', { name: 'Copy' }));
  await dialog.findByText('Created: 1. Skipped: 1.');
  expect(posts(calls)[0]!.body).toEqual({
    showIds: [5],
    dates: ['2026-12-25', '2026-12-27'],
    screenIds: [12],
    time: '21:00',
  });
  expect(dialog.getByRole('row', { name: /25 Dec 21:00, Screen 2/ })).toHaveTextContent('Created');
  const skipped = dialog.getByRole('row', { name: /27 Dec 21:00, Screen 2/ });
  expect(skipped).toHaveTextContent(/Skipped.*Other Film: 27 Dec 2026, 19:30/);
});

test('a day is copied to other dates; a refusal lands on its field', async () => {
  const calls = stubServer([show, { ...show, id: 6, status: 'CANCELLED' }], (c) =>
    c.path === '/api/admin/shows/copy-days'
      ? refuse(400, 'VALIDATION_ERROR', [
          { path: 'body.dates', message: 'makes more than 200 copies in one request' },
        ])
      : undefined,
  );
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Copy this day' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.queryByLabelText('New start time')).toBeNull();
  // nothing is sent without a date
  await userEvent.click(dialog.getByRole('checkbox', { name: /25 Dec/ }));
  await userEvent.click(dialog.getByRole('button', { name: 'Copy' }));
  expect(await dialog.findByText('Choose at least one date')).toBeInTheDocument();
  expect(posts(calls)).toHaveLength(0);
  await userEvent.click(dialog.getByRole('checkbox', { name: /25 Dec/ }));
  await userEvent.click(dialog.getByRole('button', { name: 'Copy' }));
  expect(await dialog.findByText('makes more than 200 copies in one request')).toBeInTheDocument();
  expect(posts(calls)[0]!.body).toEqual({ cinemaId: 1, fromDate: '2026-12-24', dates: ['2026-12-25'] });
});

test('the buttons follow the permissions', async () => {
  const me = (Schedules: string[]) =>
    useAuth.setState({
      me: { permissions: { Schedules }, tenantWide: true, isPlatformAdmin: false } as never,
    });
  stubServer([show]);
  me(['read']);
  renderSchedule();
  await screen.findByRole('list', { name: 'Shows on Screen 1' });
  expect(screen.queryByRole('button', { name: 'Select shows' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy this day' })).toBeNull();
  cleanup();
  me(['read', 'edit']);
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Select shows' }));
  expect(screen.getByRole('button', { name: /^Open 0 drafts/ })).toBeDisabled();
  expect(screen.queryByRole('button', { name: /^Copy/ })).toBeNull();
  await waitFor(() => expect(screen.getByText('0 selected')).toBeInTheDocument());
});
