import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ShowStatus } from '../api/generated/backoffice';
import { useAuth } from '../auth/store';
import { detail, refuse, renderSchedule, show, stubServer } from '../test/scheduleServer';
import type { Call } from '../test/scheduleServer';

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

const BASE = '/api/admin/shows/5';
/** The server's show 5 in a status; `answer` may take over a call. */
const serve = (status: ShowStatus, answer: (c: Call) => [number, unknown] | undefined = () => undefined) =>
  stubServer(
    [{ ...show, status }],
    (c) => answer(c) ?? (c.path === BASE && c.method === 'GET' ? [200, { ...detail, status }] : undefined),
  );
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');
async function openShow() {
  renderSchedule();
  await userEvent.click(await screen.findByRole('button', { name: /^The Film, 18:30/ }));
  const drawer = within(await screen.findByRole('dialog'));
  await drawer.findByLabelText('Price Gold');
  await drawer.findByText('Hindi');
  return drawer;
}
const ACTIONS = ['Open for sale', 'Take off sale', 'Close sales', 'Copy', 'Cancel show'];
const offered = (drawer: Awaited<ReturnType<typeof openShow>>) =>
  ACTIONS.filter((name) => drawer.queryByRole('button', { name }));

test.each<[ShowStatus, string[]]>([
  ['DRAFT', ['Open for sale', 'Copy', 'Cancel show']],
  ['OPEN', ['Take off sale', 'Close sales', 'Copy', 'Cancel show']],
  ['CLOSED', ['Copy', 'Cancel show']],
  ['CANCELLED', ['Copy']],
])('a show that is %s offers its next steps', async (status, names) => {
  serve(status);
  expect(offered(await openShow())).toEqual(names);
});

test('the steps follow the permissions', async () => {
  const me = (Schedules: string[]) =>
    useAuth.setState({
      me: { permissions: { Schedules }, tenantWide: true, isPlatformAdmin: false } as never,
    });
  serve('DRAFT');
  me(['read']);
  expect(offered(await openShow())).toEqual([]);
  cleanup();
  me(['read', 'create']);
  expect(offered(await openShow())).toEqual(['Copy']);
  cleanup();
  me(['read', 'edit']);
  expect(offered(await openShow())).toEqual(['Open for sale', 'Cancel show']);
});

test('opening sends the rowVersion; the drawer then shows the show on sale', async () => {
  const calls = serve('DRAFT', (c) =>
    c.path === `${BASE}/open` ? [200, { ...detail, status: 'OPEN', rowVersion: 'AAAAAAAAB9I=' }] : undefined,
  );
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Open for sale' }));
  await drawer.findByRole('button', { name: 'Take off sale' });
  expect(writes(calls)).toMatchObject([{ path: `${BASE}/open`, body: { rowVersion: show.rowVersion } }]);
});

test('a show the film or screen no longer allows says which choice is wrong', async () => {
  serve('DRAFT', (c) =>
    c.path === `${BASE}/open`
      ? refuse(409, 'CONFLICT', {
          reason: 'NOT_ALLOWED_NOW',
          problems: [{ field: 'movieFormatId', message: 'is not supported by this screen' }],
        })
      : undefined,
  );
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Open for sale' }));
  expect(await screen.findByText(/Film format is not supported by this screen/)).toBeInTheDocument();
});

test('a server fault gives the reference number for support', async () => {
  serve('OPEN', (c) =>
    c.path === `${BASE}/take-off-sale`
      ? [500, { error: { code: 'INTERNAL', message: 'Something went wrong.', requestId: 'req-7' } }]
      : undefined,
  );
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Take off sale' }));
  expect(await screen.findByText('Something went wrong. (ref req-7)')).toBeInTheDocument();
});

test('unsaved edits must be saved before a show is opened', async () => {
  serve('DRAFT');
  const drawer = await openShow();
  fireEvent.change(drawer.getByLabelText('Remarks'), { target: { value: 'x' } });
  await drawer.findByText('Save your changes first.');
  expect(drawer.getByRole('button', { name: 'Open for sale' })).toBeDisabled();
});

test.each([
  [
    {
      reason: 'PRICES_MISSING',
      column: 'price3dPaise',
      categories: [{ seatCategoryId: 22, name: 'Silver' }],
    },
    'Silver',
    'Needs a 3D extra (0 for none)',
  ],
  [
    {
      reason: 'TAX_REFUSED',
      categories: [{ seatCategoryId: 21, name: 'Gold', pricePaise: 22000, taxReason: 'PRICE_BELOW_CHARGES' }],
    },
    'Gold',
    'No tax for ₹220.00: price below charges',
  ],
])('a refused opening names the price beside its category (%#)', async (details, category, text) => {
  serve('DRAFT', (c) => (c.path === `${BASE}/open` ? refuse(422, 'UNPROCESSABLE', details) : undefined));
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Open for sale' }));
  const row = await drawer.findByRole('rowheader', { name: new RegExp(`^${category}`) });
  await waitFor(() => expect(row).toHaveTextContent(text));
  // and at the top, for a category that is not in the list
  expect(drawer.getByText(`${category}: ${text}`)).toBeInTheDocument();
});

test('on sale only prices and channels can be changed, by their own call', async () => {
  const calls = serve('OPEN');
  const drawer = await openShow();
  expect(drawer.getByLabelText('Start time')).toBeDisabled();
  expect(drawer.getByLabelText('Remarks')).toBeDisabled();
  expect(drawer.getByLabelText('Price Gold')).toBeEnabled();
  await userEvent.click(drawer.getByRole('checkbox', { name: 'Web' }));
  fireEvent.change(drawer.getByLabelText('Price Gold'), { target: { value: '250' } });
  await userEvent.click(drawer.getByRole('button', { name: 'Save prices and channels' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes(calls)).toHaveLength(1);
  expect(writes(calls)[0]).toMatchObject({ method: 'PUT', path: `${BASE}/sales` });
  expect(writes(calls)[0]!.body).toEqual({
    rowVersion: show.rowVersion,
    prices: [
      { seatCategoryId: 21, pricePaise: 25000, price3dPaise: null },
      { seatCategoryId: 22, pricePaise: null, price3dPaise: null },
    ],
    salesChannels: [
      { salesChannelId: 31, isOpen: false },
      { salesChannelId: 32, isOpen: false },
    ],
  });
});

test('take off sale goes at once; a status changed by someone else offers a reload', async () => {
  const calls = serve('OPEN', (c) =>
    c.path === `${BASE}/take-off-sale` ? refuse(409, 'SHOW_NOT_OPEN') : undefined,
  );
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Take off sale' }));
  await drawer.findByText(/status of this show has changed/);
  expect(drawer.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  expect(writes(calls)).toHaveLength(1);
});

test.each([
  ['Close sales', 'Close this show?', 'Close sales', 'close', 'CLOSED'],
  ['Cancel show', 'Cancel this show?', 'Yes, cancel the show', 'cancel', 'CANCELLED'],
])('%s asks first', async (button, title, yes, path, status) => {
  const calls = serve('OPEN', (c) =>
    c.path === `${BASE}/${path}` ? [200, { ...detail, status }] : undefined,
  );
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: button }));
  const ask = (await screen.findByText(title, { selector: '.ant-modal-confirm-title' })).closest<HTMLElement>(
    '.ant-modal',
  )!;
  expect(writes(calls)).toHaveLength(0);
  await userEvent.click(within(ask).getByRole('button', { name: yes }));
  await drawer.findByText('Only a draft can be changed.');
  expect(writes(calls)).toMatchObject([{ path: `${BASE}/${path}`, body: { rowVersion: show.rowVersion } }]);
  // jsdom ends no animations, so the closed question stays in the page: it is on its way out
  await waitFor(() => expect(ask.className).toMatch(/-leave/));
});

const sold = (c: Call): [number, unknown] | undefined => {
  if (c.path !== `${BASE}/cancel`) return undefined;
  return (c.body as { cancelBookings?: boolean }).cancelBookings
    ? [200, { ...detail, status: 'CANCELLED' }]
    : refuse(409, 'CONFLICT', { reason: 'HAS_BOOKINGS', bookings: 3 });
};
async function cancelShow() {
  const drawer = await openShow();
  await userEvent.click(drawer.getByRole('button', { name: 'Cancel show' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Yes, cancel the show' }));
  return drawer;
}

test('a show with bookings asks once more, with their number, and then cancels them too', async () => {
  const calls = serve('OPEN', sold);
  const drawer = await cancelShow();
  await screen.findByText(/3 bookings will be cancelled with the show.*box office/);
  expect(writes(calls)).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel show and bookings' }));
  await drawer.findByText('Only a draft can be changed.');
  expect(writes(calls)[1]!.body).toEqual({ rowVersion: show.rowVersion, cancelBookings: true });
});

test('without the right to cancel bookings there is only the refusal', async () => {
  useAuth.setState({
    me: {
      permissions: { Schedules: ['read', 'edit'], Bookings: ['read'] },
      tenantWide: true,
      isPlatformAdmin: false,
    } as never,
  });
  const calls = serve('OPEN', sold);
  await cancelShow();
  await waitFor(() => expect(document.querySelector('.ant-message-error')).not.toBeNull());
  expect(screen.queryByText('Cancel the bookings too?')).toBeNull();
  expect(writes(calls)).toHaveLength(1);
});
