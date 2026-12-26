import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, ConfigProvider } from 'antd';
import { useAuth } from '../auth/store';
import { BookingsPage, readSearch } from './BookingsPage';
import { PaymentsAttentionPage } from './PaymentsAttentionPage';
import { RefundsPage } from './RefundsPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const show = {
  id: 7,
  movie: 'Kantara',
  cinemaId: 3,
  cinema: 'Grand',
  screen: 'Audi 1',
  startsAtUtc: '2026-12-24T13:00:00.000Z',
  timeZone: 'Asia/Kolkata',
};
const customer = { name: 'Asha', mobile: '9876543210', email: null };
const booking = {
  id: 'b-1',
  bookingCode: 'ABCDEFGHJK',
  status: 'CONFIRMED',
  seatCount: 1,
  totalPaise: 20000,
  discountPaise: 0,
  confirmedAtUtc: '2026-12-24T10:00:00.000Z',
  channel: 'Website',
  partner: null,
  customer,
  show,
};
const breakup = {
  netPaise: 17858,
  cgstPaise: 1071,
  sgstPaise: 1071,
  serviceChargePaise: 0,
  tmcPaise: 0,
  cessPaise: 0,
  lbetPaise: 0,
};
const payment = {
  id: 'p-1',
  provider: 'CASHFREE',
  status: 'CAPTURED',
  outcome: 'REFUND_DUE',
  reason: 'DUPLICATE_CAPTURE',
  amountPaise: 20000,
  capturedPaise: 20000,
  capturedCurrency: 'INR',
  method: 'upi',
  reference: null,
  gatewayOrderId: 'order-1',
  gatewayPaymentId: 'pay-1',
  createdAtUtc: '2026-12-24T09:58:00.000Z',
  refund: { id: 'r-1', status: 'FAILED', amountPaise: 20000, settledOutsideRef: null, completedAtUtc: null },
};
const detail = {
  ...booking,
  partnerRef: null,
  checkedInAtUtc: null,
  cancelledAtUtc: null,
  cancelReason: null,
  seller: { legalName: 'Grand Co', gstin: null },
  seats: [
    {
      seatId: 1,
      label: 'A1',
      category: 'Gold',
      pricePaise: 20000,
      rebatePaise: 0,
      payablePaise: 20000,
      breakup,
    },
  ],
  payments: [payment],
};
const refund = {
  id: 'r-1',
  status: 'FAILED',
  attempt: 1,
  amountPaise: 20000,
  currency: 'INR',
  reason: 'SHOW_OVER',
  failedTries: 0,
  canRetry: true,
  settledOutsideRef: null,
  method: 'upi',
  gatewayOrderId: 'order-1',
  gatewayPaymentId: 'pay-1',
  createdAtUtc: '2026-12-24T10:00:00.000Z',
  updatedAtUtc: '2026-12-24T10:00:00.000Z',
  completedAtUtc: null,
  booking: null,
  customer,
  show,
};

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

interface Write {
  url: string;
  body: unknown;
  key: string | null;
}
/** The page at an address; `items` answers the lists by path, `answer` the writes. */
function open(
  page: React.ReactNode,
  path: string,
  items: Record<string, unknown[]>,
  answer: (n: number) => Response = () => json(200, {}),
) {
  const reads: string[] = [];
  const writes: Write[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const key = new Headers(init.headers).get('Idempotency-Key');
        writes.push({ url, body: JSON.parse(String(init.body)), key });
        return answer(writes.length);
      }
      reads.push(url);
      if (url === '/api/admin/bookings/b-1') return json(200, detail);
      const found = items[url.split('?')[0]!.replace('/api/admin', '')] ?? [];
      return json(200, { items: found, page: 1, pageSize: 25, total: found.length });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {/* jsdom ends no animation: a closed popup would stay */}
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AntApp>
          <MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>
        </AntApp>
      </ConfigProvider>
    </QueryClientProvider>,
  );
  return { reads, writes };
}
const as = (permissions: Record<string, string[]>) =>
  useAuth.setState({ me: { id: 1, permissions } as never });

test('what is typed is read as a mobile number or a booking code', () => {
  for (const text of ['9876543210', ' 98765 43210 ', '+91 98765-43210', '919876543210', '09876543210'])
    expect(readSearch(text)).toEqual({ mobile: '9876543210' });
  expect(readSearch('abcde fghjk')).toEqual({ code: 'ABCDEFGHJK' });
  for (const text of ['12345', '1234', 'ABCDEFGHIO', 'asha@example.test', '98765432101'])
    expect(readSearch(text)).toBeNull();
});

test('nothing is asked before a search; then the bookings, and one with its payments', async () => {
  as({ Bookings: ['read'] });
  const { reads } = open(<BookingsPage />, '/bookings', { '/bookings': [booking] });
  expect(screen.getByText(/Search by mobile number/)).toBeInTheDocument();
  // Without the right to read schedules there is no show to choose.
  expect(screen.queryByLabelText('Cinema')).not.toBeInTheDocument();
  const box = screen.getByLabelText('Mobile number or booking code');
  await userEvent.type(box, '12345{Enter}');
  expect(await screen.findByText(/mobile number of 10 digits/)).toBeInTheDocument();
  expect(reads).toEqual([]);

  await userEvent.clear(box);
  await userEvent.type(box, '98765 43210{Enter}');
  await userEvent.click(await screen.findByRole('button', { name: 'ABCDEFGHJK' }));
  expect(reads[0]).toBe('/api/admin/bookings?page=1&pageSize=25&mobile=9876543210');
  const drawer = within(await screen.findByRole('dialog'));
  expect(await drawer.findByText('Paid twice')).toBeInTheDocument();
  expect(drawer.getByText('A1')).toBeInTheDocument();
  expect(drawer.getAllByText('CGST').length).toBeGreaterThan(0);
  // Nobody paid cess: no column of zeros.
  expect(drawer.queryByText('Cess')).not.toBeInTheDocument();
});

test('by show: a cinema and a date lead to its shows', async () => {
  const { reads } = open(<BookingsPage />, '/bookings?showId=7', { '/bookings': [booking] });
  expect(await screen.findByText('ABCDEFGHJK')).toBeInTheDocument();
  expect(reads).toContain('/api/admin/bookings?page=1&pageSize=25&showId=7');
  expect(screen.getByLabelText('Cinema')).toBeInTheDocument();
  expect(screen.getByText('The chosen show')).toBeInTheDocument();
});

test('try again: the same click after no answer has the same key, a new decision a new one', async () => {
  as({ Refunds: ['read', 'edit'] });
  const { reads, writes } = open(<RefundsPage />, '/refunds', { '/refunds': [refund] }, (n) => {
    if (n === 1) throw new TypeError('no answer');
    if (n === 2)
      return json(409, { error: { code: 'CONFLICT', message: 'No longer waiting', requestId: 'r' } });
    return json(200, { id: 'r-1', status: 'PENDING', attempt: 2 });
  });
  expect(await screen.findByText('The show was over')).toBeInTheDocument();
  expect(reads[0]).toBe('/api/admin/refunds?page=1&pageSize=25');
  for (let n = 1; n <= 3; n += 1) {
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(writes).toHaveLength(n));
    await waitFor(() => expect(screen.queryByRole('button', { name: /OK/ })).not.toBeInTheDocument());
  }
  expect(writes[0]).toMatchObject({ url: '/api/admin/refunds/r-1/retry', body: { attempt: 1 } });
  const [first, second, third] = writes.map((w) => w.key);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toBe(first);
  expect(third).not.toBe(first);
});

test('settled outside needs a reference; another reference is another decision', async () => {
  as({ Refunds: ['read', 'edit'] });
  const { writes } = open(
    <RefundsPage />,
    '/refunds',
    { '/refunds': [{ ...refund, canRetry: false }] },
    (n) => (n === 1 ? json(503, {}) : json(200, { id: 'r-1', status: 'SETTLED_OUTSIDE', attempt: 1 })),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Settled outside' }));
  // An account this installation doesn't send for.
  expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  const dialog = within(await screen.findByRole('dialog'));
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  expect(await dialog.findByText('Required')).toBeInTheDocument();
  expect(writes).toEqual([]);
  await userEvent.type(dialog.getByLabelText('Reference'), 'UTR 1');
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  await waitFor(() => expect(dialog.getByLabelText('Reference')).toBeEnabled());
  await userEvent.type(dialog.getByLabelText('Reference'), '2');
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(writes.map((w) => w.body)).toEqual([
    { attempt: 1, reference: 'UTR 1' },
    { attempt: 1, reference: 'UTR 12' },
  ]);
  expect(writes[1]!.key).not.toBe(writes[0]!.key);
});

test('a refund that is still tried has a warning and nothing to decide', async () => {
  open(<RefundsPage />, '/refunds', {
    '/refunds': [{ ...refund, status: 'PENDING', failedTries: 7, canRetry: false }],
  });
  expect(await screen.findByText('7 failed tries, still trying')).toBeInTheDocument();
  for (const name of ['Try again', 'Settled outside'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
});

test('who may only read refunds decides nothing, and gets no link to a booking they can’t open', async () => {
  as({ Refunds: ['read'] });
  open(<RefundsPage />, '/refunds', {
    '/refunds': [{ ...refund, booking: { id: 'b-1', bookingCode: 'ABCDEFGHJK' } }],
  });
  expect(await screen.findByText('ABCDEFGHJK')).toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  for (const name of ['Try again', 'Settled outside'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
});

test('payments to check show whether money was seen, also of another currency', async () => {
  const waiting = {
    ...refund,
    id: 'p-2',
    status: 'PENDING',
    outcome: null,
    isMoneySeen: true,
    capturedPaise: 500,
    capturedCurrency: 'USD',
    failedTries: 6,
    nextCheckAtUtc: '2026-12-24T11:00:00.000Z',
  };
  open(<PaymentsAttentionPage />, '/payments/needing-attention', {
    '/payments/needing-attention': [waiting],
  });
  expect(await screen.findByText('Money was received')).toBeInTheDocument();
  expect(screen.getByText('Received 500 (smallest unit of USD)')).toBeInTheDocument();
  expect(screen.getByText('No ticket')).toBeInTheDocument();
});
