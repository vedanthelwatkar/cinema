import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAuth } from '../auth/store';
import { NAV } from '../nav';
import { refuse, renderSchedule, show, stubServer } from '../test/scheduleServer';
import { dayLabel } from './dates';

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

const me = (permissions: Record<string, string[]>) =>
  useAuth.setState({ me: { permissions, tenantWide: true, isPlatformAdmin: false } as never });

test('the schedule is in the menu for those who may read schedules', () => {
  const item = NAV.flatMap((g) => g.items).find((i) => i.path === '/schedules');
  expect(item?.modules).toEqual(['Schedules']);
});

test('day view: a row per screen, shows with film, time, cleaning and status', async () => {
  const calls = stubServer([show, { ...show, id: 6, screenId: 12, screenName: 'Screen 2', status: 'OPEN' }]);
  renderSchedule();
  const first = await screen.findByRole('list', { name: 'Shows on Screen 1' });
  const block = within(first).getByRole('button', {
    name: 'The Film, 18:30 to 21:15, cleaning until 21:30, Draft',
  });
  // 12.5 hours after 06:00 at 1.6 px a minute
  expect(block.closest('li')).toHaveStyle({ left: '1200px' });
  expect(screen.getByTestId('cleaning-5')).toHaveStyle({ width: '24px' });
  expect(screen.getAllByTestId('hour')[0]).toHaveTextContent('06:00');
  const second = screen.getByRole('list', { name: 'Shows on Screen 2' });
  expect(within(second).getByRole('button', { name: /Open$/ })).toBeInTheDocument();
  const { query } = calls.find((c) => c.path === '/api/admin/shows')!;
  // the evening before too: a late show may run into this day
  expect([query.get('cinemaId'), query.get('fromDate'), query.get('toDate')]).toEqual([
    '1',
    '2026-12-23',
    '2026-12-24',
  ]);
});

test('day view: a show of the evening before that still runs is drawn to its end, and is not one of the day', async () => {
  const late = {
    ...show,
    id: 8,
    businessDate: '2026-12-23',
    time: '04:30',
    startsAtUtc: '2026-12-23T23:00:00.000Z',
    endsAtUtc: '2026-12-24T01:30:00.000Z', // 07:00, then cleaning
  };
  const over = { ...late, id: 9, movieTitle: 'Over', endsAtUtc: '2026-12-24T00:10:00.000Z' };
  stubServer([late, over, { ...late, id: 10, movieTitle: 'Gone', status: 'CANCELLED' }, show]);
  renderSchedule();
  const first = await screen.findByRole('list', { name: 'Shows on Screen 1' });
  const rest = within(first).getByText(`The Film of ${dayLabel('2026-12-23')}, 04:30: screen free at 07:15`);
  // 75 minutes after 06:00
  expect(rest).toHaveStyle({ left: '0px', width: '120px' });
  expect(within(first).getAllByRole('listitem')).toHaveLength(2);
  expect(within(first).getAllByRole('button')).toHaveLength(1);
  expect(screen.getByText('Shows: 1')).toBeInTheDocument();
});

test('week view: seven dates by screen, every page loaded; a date opens its day', async () => {
  const many = Array.from({ length: 101 }, (_, i) => ({
    ...show,
    id: i + 1,
    movieTitle: `Film ${String(i + 1)}`,
  }));
  many.push({ ...show, id: 200, businessDate: '2026-12-30', movieTitle: 'Last Film', status: 'CANCELLED' });
  const calls = stubServer(many);
  renderSchedule('?cinemaId=1&date=2026-12-24&view=week');
  const table = await screen.findByRole('table', { name: 'Week view' });
  expect(within(table).getAllByRole('columnheader')).toHaveLength(8);
  expect(within(table).getByRole('button', { name: 'Film 101, 18:30, Draft' })).toBeInTheDocument();
  const last = within(table).getByRole('button', { name: 'Last Film, 18:30, Cancelled' });
  // the seventh date, in the row of its screen
  expect(last.closest('td')!.cellIndex).toBe(7);
  expect(last.closest('tr')).toHaveTextContent('Screen 1');
  const lists = calls.filter((c) => c.path === '/api/admin/shows');
  expect(lists.map((c) => c.query.get('page'))).toEqual(['1', '2']);
  expect(lists[0]!.query.get('toDate')).toBe('2026-12-30');

  await userEvent.click(within(table).getByRole('button', { name: /25 Dec/ }));
  await screen.findByRole('region', { name: 'Day view' });
  expect(screen.getByLabelText('Business date')).toHaveValue('2026-12-25');
});

test('next day moves the business date', async () => {
  const calls = stubServer([]);
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Next day' }));
  await waitFor(() =>
    expect(
      calls
        .filter((c) => c.path === '/api/admin/shows')
        .at(-1)!
        .query.get('fromDate'),
    ).toBe('2026-12-24'),
  );
  await screen.findByRole('region', { name: 'Day view' });
});

test('read only: no buttons to add a show', async () => {
  me({ Schedules: ['read'], Cinemas: ['read'], Screens: ['read'] });
  stubServer([show]);
  renderSchedule();
  await screen.findByRole('list', { name: 'Shows on Screen 1' });
  expect(screen.queryByRole('button', { name: /Add show/ })).toBeNull();
});

test('without the screen list the screens of the shows are listed, and the page says so', async () => {
  stubServer([show], (c) => (c.path === '/api/admin/screens' ? refuse(403, 'FORBIDDEN') : undefined));
  renderSchedule();
  expect(await screen.findByRole('list', { name: 'Shows on Screen 1' })).toBeInTheDocument();
  expect(screen.getByText(/Could not load the screens/)).toBeInTheDocument();
});

test('another date or view starts with nothing picked', async () => {
  stubServer([show]);
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Select shows' }));
  await userEvent.click(await screen.findByRole('button', { name: /The Film, 18:30/ }));
  expect(screen.getByText('1 selected')).toBeInTheDocument();
  await userEvent.click(screen.getByText('Week'));
  expect(await screen.findByRole('table', { name: 'Week view' })).toBeInTheDocument();
  expect(screen.getByText('0 selected')).toBeInTheDocument();
  await userEvent.click(screen.getByText('Day'));
  await screen.findByRole('region', { name: 'Day view' });
  expect(screen.getByText('0 selected')).toBeInTheDocument();
});
