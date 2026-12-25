import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAuth } from '../auth/store';
import { detail, refuse, renderSchedule, show, stubServer } from '../test/scheduleServer';
import type { Call } from '../test/scheduleServer';

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

const isSave = (c: Call) => c.method === 'PUT' || c.method === 'POST';
const saves = (calls: Call[]) => calls.filter(isSave);
const readAll = { Schedules: ['read', 'edit'], Cinemas: ['read'], Screens: ['read'], Movies: ['read'] };
const me = (permissions: Record<string, string[]>) =>
  useAuth.setState({ me: { permissions, tenantWide: true, isPlatformAdmin: false } as never });

/** Opens the show of the day view and waits for its form. */
async function openShow() {
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: /^The Film, 18:30/ }));
  const drawer = await screen.findByRole('dialog');
  await within(drawer).findByLabelText('Price Gold');
  await within(drawer).findByText('Hindi');
  return within(drawer);
}
const type = (el: HTMLElement, text: string) => {
  fireEvent.change(el, { target: { value: text } });
  fireEvent.blur(el);
};
const pick = async (label: string, option: string) => {
  fireEvent.mouseDown(screen.getByLabelText(label));
  await userEvent.click(await screen.findByText(option, { selector: '.ant-select-item-option-content' }));
};

test('rupees typed are sent as exact paise, with the rowVersion; untouched channels are left out', async () => {
  const calls = stubServer([show], (c) =>
    c.path === '/api/admin/shows/5' && c.method === 'GET'
      ? [200, { ...detail, movieFormatId: 2 }]
      : undefined,
  );
  const drawer = await openShow();
  expect(drawer.getByLabelText('Price Gold')).toHaveValue('220.00');
  // 1.15 * 100 and 290.29 * 100 are not whole numbers in floating point
  type(drawer.getByLabelText('Price Gold'), '290.29');
  type(drawer.getByLabelText('3D extra Silver'), '1.15');
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const [put] = saves(calls);
  expect(put!.path).toBe('/api/admin/shows/5');
  expect(put!.body).toMatchObject({
    rowVersion: show.rowVersion,
    businessDate: '2026-12-24',
    time: '18:30',
    prices: [
      { seatCategoryId: 21, pricePaise: 29029, price3dPaise: null },
      { seatCategoryId: 22, pricePaise: null, price3dPaise: 115 },
    ],
  });
  expect(put!.body).not.toHaveProperty('salesChannels');
  // the schedule is read again
  expect(calls.filter((c) => c.path === '/api/admin/shows' && c.method === 'GET').length).toBeGreaterThan(1);
});

test('a show that is not in 3D has no 3D extra to type', async () => {
  stubServer([show]);
  const drawer = await openShow();
  await waitFor(() => expect(drawer.getByLabelText('3D extra Gold')).toBeDisabled());
  expect(drawer.getByLabelText('Price Gold')).toBeEnabled();
});

test('a changed channel list is sent whole', async () => {
  const calls = stubServer([show]);
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('checkbox', { name: 'Partner' }));
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(saves(calls)).toHaveLength(1));
  expect(saves(calls)[0]!.body!.salesChannels).toEqual([
    { salesChannelId: 31, isOpen: true },
    { salesChannelId: 32, isOpen: true },
  ]);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('server errors land on their fields', async () => {
  stubServer([show], (c) =>
    isSave(c)
      ? refuse(400, 'VALIDATION_ERROR', [
          { path: 'body.time', message: 'must be in the future' },
          { path: 'body.prices.0.pricePaise', message: 'is too high' },
          { path: 'body.salesChannels.0.salesChannelId', message: 'Web cannot sell this film' },
        ])
      : undefined,
  );
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('checkbox', { name: 'Partner' }));
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  const itemOf = (text: string) => drawer.getByText(text).closest('.ant-form-item');
  await drawer.findByText('must be in the future');
  expect(itemOf('must be in the future')).toContainElement(drawer.getByLabelText('Start time'));
  expect(itemOf('is too high')).toContainElement(drawer.getByLabelText('Price Gold'));
  expect(itemOf('Web cannot sell this film')).toContainElement(drawer.getByRole('checkbox', { name: 'Web' }));
});

test('an overlap lists the shows in the way, in cinema time', async () => {
  const inTheWay = {
    id: 9,
    movieTitle: 'Other Film',
    startsAtUtc: '2026-12-24T14:00:00.000Z',
    endsAtUtc: '2026-12-24T16:00:00.000Z',
    cleaningMinutes: 20,
  };
  stubServer([show], (c) => (isSave(c) ? refuse(409, 'SHOW_OVERLAP', { shows: [inTheWay] }) : undefined));
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  const item = await drawer.findByText(/Other Film/);
  expect(item).toHaveTextContent(/19:30 to .*21:30, then 20 minutes of cleaning/);
});

test.each([
  ['STALE_WRITE', undefined, /Someone else changed this record/],
  ['CONFLICT', { reason: 'NOT_DRAFT' }, /status of this show has changed/],
])('%s keeps the input and offers a reload', async (code, details, text) => {
  let opened = false;
  stubServer([show], (c) => {
    if (isSave(c)) {
      opened = true;
      return refuse(409, code, details);
    }
    return opened && c.path === '/api/admin/shows/5' ? [200, { ...detail, status: 'OPEN' }] : undefined;
  });
  const drawer = await openShow();
  type(drawer.getByLabelText('Remarks'), 'mine');
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  await drawer.findByText(text);
  expect(drawer.getByLabelText('Remarks')).toHaveValue('mine');
  await userEvent.click(drawer.getByRole('button', { name: 'Reload' }));
  await drawer.findByText('On sale: only prices and sales channels can be changed.');
  expect(drawer.getByLabelText('Remarks')).toHaveValue('');
  expect(drawer.getByLabelText('Remarks')).toBeDisabled();
  expect(drawer.queryByRole('button', { name: 'Save draft' })).toBeNull();
});

test('without Pricing:edit prices are read-only and not sent', async () => {
  me({ ...readAll, Pricing: ['read'] });
  const calls = stubServer([show]);
  const drawer = await openShow();
  expect(drawer.getByLabelText('Price Gold')).toBeDisabled();
  expect(drawer.getByLabelText('Start time')).toBeEnabled();
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(saves(calls)).toHaveLength(1));
  expect(saves(calls)[0]!.body).not.toHaveProperty('prices');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('without Schedules:edit everything is read-only', async () => {
  me({ ...readAll, Schedules: ['read'], Pricing: ['read', 'edit'] });
  stubServer([show]);
  const drawer = await openShow();
  expect(drawer.getByLabelText('Start time')).toBeDisabled();
  expect(drawer.getByLabelText('Price Gold')).toBeDisabled();
  expect(drawer.getByRole('checkbox', { name: 'Web' })).toBeDisabled();
  expect(drawer.queryByRole('button', { name: 'Save draft' })).toBeNull();
});

test('price history: amounts in rupees, only for those who may read prices', async () => {
  const change = {
    id: 1,
    seatCategoryId: 21,
    oldPricePaise: null,
    newPricePaise: 22000,
    oldPrice3dPaise: null,
    newPrice3dPaise: null,
    source: 'MANUAL',
    changedByUserId: 3,
    changedAtUtc: '2026-12-23T06:30:00.000Z',
  };
  stubServer([show], (c) =>
    c.path === '/api/admin/shows/5/price-history'
      ? [200, { items: [change], pageSize: 25, nextCursor: null }]
      : undefined,
  );
  me({ ...readAll, Pricing: ['read'] });
  const drawer = await openShow();
  await userEvent.click(drawer.getByText('Price history'));
  expect(await drawer.findByText('none → ₹220.00')).toBeInTheDocument();
  expect(drawer.getByText(/23 Dec 2026, 12:00/)).toBeInTheDocument();
  cleanup();
  me(readAll);
  expect((await openShow()).queryByText('Price history')).toBeNull();
});

test('another film: what came from the old one is cleared, open channels stay open where it may be sold', async () => {
  const channel = (salesChannelId: number, isAllowed: boolean) => ({
    salesChannelId,
    name: `Channel ${String(salesChannelId)}`,
    code: 'C',
    channelType: 'ONLINE',
    isAllowed,
  });
  const calls = stubServer([show], (c) => {
    if (c.path === '/api/admin/movies/8/classification')
      return [
        200,
        { languageIds: [2], movieFormatIds: [2], soundFormatIds: [], genreIds: [], rowVersion: 'x' },
      ];
    if (c.path === '/api/admin/movies/8/sales-channels')
      return [200, { rowVersion: 'x', items: [channel(31, true), channel(32, true)] }];
    return undefined;
  });
  const drawer = await openShow();
  expect(drawer.getByLabelText('Interval (minutes)')).toHaveValue('15');
  await pick('Film', 'F8 — Second Film');
  expect(drawer.getByLabelText('Interval (minutes)')).toHaveValue('');
  expect(await drawer.findByRole('checkbox', { name: 'Channel 31' })).toBeChecked();
  expect(drawer.getByRole('checkbox', { name: 'Channel 32' })).not.toBeChecked();
  await pick('Language', 'Tamil');
  await pick('Format', '3D');
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(saves(calls)).toHaveLength(1));
  const { body } = saves(calls)[0]!;
  expect(body).toMatchObject({ movieId: 8, languageId: 2, movieFormatId: 2, soundFormatId: null });
  expect(body!.salesChannels).toEqual([
    { salesChannelId: 31, isOpen: true },
    { salesChannelId: 32, isOpen: false },
  ]);
  expect(body).not.toHaveProperty('intervalMinutes');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('channels that could not be loaded say so', async () => {
  stubServer([], (c) =>
    c.path === '/api/admin/masters/sales-channels' ? refuse(403, 'FORBIDDEN') : undefined,
  );
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Add show on Screen 1' }));
  await within(await screen.findByRole('dialog')).findByLabelText('Business date');
  await pick('Film', 'F7 — The Film');
  expect(await screen.findByText(/Could not load the sales channels/)).toBeInTheDocument();
});

test('new show: starts on the chosen screen and date, offers what film and screen share', async () => {
  const calls = stubServer([]);
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: 'Add show on Screen 1' }));
  const drawer = within(await screen.findByRole('dialog'));
  expect(await drawer.findByLabelText('Business date')).toHaveValue('2026-12-24');
  // nothing is sent while required fields are empty
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  expect(await drawer.findByText('Film is required')).toBeInTheDocument();
  expect(saves(calls)).toHaveLength(0);

  await pick('Film', 'F7 — The Film');
  // a channel that sells no tickets is not offered
  expect(await drawer.findByRole('checkbox', { name: 'Web' })).toBeChecked();
  expect(drawer.queryByRole('checkbox', { name: 'Snacks' })).toBeNull();
  await pick('Language', 'Hindi');
  fireEvent.mouseDown(drawer.getByLabelText('Format'));
  await screen.findByText('2D', { selector: '.ant-select-item-option-content' });
  // 3D is only on the screen, IMAX only on the film
  for (const other of ['3D', 'IMAX'])
    expect(screen.queryByText(other, { selector: '.ant-select-item-option-content' })).toBeNull();
  await userEvent.click(screen.getByText('2D', { selector: '.ant-select-item-option-content' }));
  type(drawer.getByLabelText('Start time'), '00:30');
  await userEvent.click(drawer.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(saves(calls)).toHaveLength(1));
  const { method, body } = saves(calls)[0]!;
  expect(method).toBe('POST');
  expect(body).toMatchObject({
    screenId: 11,
    movieId: 7,
    languageId: 1,
    movieFormatId: 1,
    businessDate: '2026-12-24',
    time: '00:30',
    // the cinema's usual ones
    trailerMinutes: 12,
    bookingClosesMinutesBefore: 10,
  });
  // left to the server: the film's own interval and credits, and every channel it may be sold on
  for (const left of ['intervalMinutes', 'endCreditMinutes', 'salesChannels'])
    expect(body).not.toHaveProperty(left);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
