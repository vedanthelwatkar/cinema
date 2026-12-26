import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import { discountText, voucherState } from './terms';
import { VoucherPage } from './VoucherPage';
import { VOUCHERS, VouchersPage } from './VouchersPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const voucher = {
  id: 4,
  name: 'Diwali',
  codeType: 'SHARED',
  code: 'DIWALI-50',
  codeCount: 1,
  usedCount: 3,
  discountType: 'FLAT',
  valuePaise: 5000,
  percentBps: null,
  maxDiscountPaise: null,
  minOrderPaise: null,
  validFromUtc: '2026-01-01T00:00:00.000Z',
  validToUtc: '2099-01-01T00:00:00.000Z',
  usesPerCode: 100,
  perCustomerLimit: null,
  isActive: true,
  createdAtUtc: '2026-01-01T00:00:00.000Z',
  updatedAtUtc: '2026-01-01T00:00:00.000Z',
  rowVersion: 'AAAAAAAAB9E=',
  cinemaIds: [],
  movieIds: [],
  seatCategoryIds: [],
};
const generated = { ...voucher, codeType: 'GENERATED', code: null, codeCount: 4990, usesPerCode: 1 };
const use = {
  bookingId: 'b-1',
  bookingCode: 'ABCDEFGHJK',
  status: 'CANCELLED',
  code: 'DIWALI-50',
  cinema: 'Grand',
  totalPaise: 20000,
  discountPaise: 5000,
  confirmedAtUtc: '2026-12-24T10:00:00.000Z',
  timeZone: 'Asia/Kolkata',
};

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

function open(
  path: string,
  one: unknown = voucher,
  answer: (url: string) => Response = () => json(200, one),
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const writes: { method: string; url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' || init?.method === 'PUT') {
        writes.push({ method: init.method, url, body: JSON.parse(String(init.body)) as never });
        return answer(url);
      }
      const page = (items: unknown[]) => ({ items, page: 1, pageSize: 25, total: items.length });
      if (url.includes('/usage')) return json(200, { ...page([use]), totalDiscountPaise: 5000 });
      if (/\/vouchers\/\d+$/.test(url)) return json(200, one);
      return json(200, page(/\/vouchers(\?|$)/.test(url) ? [one] : []));
    }),
  );
  render(
    <QueryClientProvider client={client}>
      <AntApp>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/vouchers" element={<VouchersPage />} />
            <Route path="/vouchers/:id" element={<VoucherPage />} />
          </Routes>
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  return writes;
}

describe('how a voucher reads', () => {
  test('the discount', () => {
    expect(discountText(voucher as never)).toMatch(/₹50(\.00)? off/);
    const percent = { discountType: 'PERCENT', valuePaise: null, percentBps: 1250 } as const;
    expect(discountText({ ...percent, maxDiscountPaise: null })).toBe('12.5% off');
    expect(discountText({ ...percent, maxDiscountPaise: 7500 })).toMatch(/12.5% off, at most ₹75/);
  });
  test('its state', () => {
    const at = Date.parse('2026-06-01T00:00:00Z');
    expect(voucherState(voucher, at).text).toBe('Running');
    expect(voucherState(voucher, 0).text).toBe('Not started');
    expect(voucherState(voucher, Date.parse(voucher.validToUtc)).text).toBe('Ended');
    expect(voucherState({ ...voucher, isActive: false }, at).text).toBe('Inactive');
  });
});

test('the list names the code, the discount and the uses, and leads to the voucher', async () => {
  open('/vouchers');
  await userEvent.click(await screen.findByRole('link', { name: 'Diwali' }));
  expect(await screen.findByText('Rules')).toBeInTheDocument();
  expect(await screen.findByText('ABCDEFGHJK')).toBeInTheDocument();
  expect(screen.getByText(/1 booking, ₹50/)).toBeInTheDocument();
});

test('a new voucher: only what is on the form is sent, and an answer about a field lands on it', async () => {
  const writes = open('/vouchers/new', voucher, () =>
    json(409, {
      error: { code: 'DUPLICATE', message: 'x', details: { field: 'name' }, requestId: 'r' },
    }),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
  expect((await screen.findAllByText('Required')).length).toBeGreaterThan(3);
  expect(writes).toEqual([]);
  await userEvent.type(screen.getByLabelText('Name'), 'New year');
  await userEvent.type(screen.getByLabelText('Amount off'), '50');
  await userEvent.click(screen.getByRole('radio', { name: 'Percentage' }));
  await userEvent.type(await screen.findByLabelText('Percentage off'), '10');
  const time = (label: string, value: string) =>
    userEvent.type(screen.getByLabelText(label), value, { initialSelectionStart: 0 });
  await time('Valid from (IST)', '2027-01-01T00:00');
  await time('Valid to (IST)', '2027-01-02T00:00');
  await userEvent.type(screen.getByLabelText('Code'), 'NEW-27');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.body).toEqual({
    name: 'New year',
    discountType: 'PERCENT',
    valuePaise: null,
    percentBps: 1000,
    maxDiscountPaise: null,
    minOrderPaise: null,
    validFromUtc: '2026-12-31T18:30:00.000Z',
    validToUtc: '2027-01-01T18:30:00.000Z',
    usesPerCode: null,
    perCustomerLimit: null,
    cinemaIds: [],
    movieIds: [],
    seatCategoryIds: [],
    codeType: 'SHARED',
    code: 'NEW-27',
    codeCount: null,
    codePrefix: null,
  });
  expect(await screen.findByText('This name is already in use')).toBeInTheDocument();
});

test('generated codes: more of them up to the limit; a change names the version it saw', async () => {
  const writes = open('/vouchers/4', generated);
  expect(await screen.findByText('4990 generated codes')).toBeInTheDocument();
  expect(screen.getByText('At most 10')).toBeInTheDocument();
  expect(screen.queryByLabelText('Bookings in total')).not.toBeInTheDocument();
  await userEvent.type(screen.getByLabelText('How many codes'), '10');
  await userEvent.click(screen.getByRole('button', { name: 'Generate more codes' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    url: '/api/admin/vouchers/4/codes',
    body: { rowVersion: voucher.rowVersion, codeCount: 10, codePrefix: null },
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
  await userEvent.click(within(await screen.findByRole('tooltip')).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toMatchObject({
    url: '/api/admin/vouchers/4/deactivate',
    body: { rowVersion: voucher.rowVersion },
  });
});

test('a colleague’s newer version never carries what this form still shows', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Seen before, and shown again while the server is asked.
  client.setQueryData([VOUCHERS, 'one', 4], { ...voucher, rowVersion: 'b2xk' });
  const writes = open('/vouchers/4', { ...voucher, usesPerCode: 5 }, undefined, client);
  expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.body).toMatchObject({ rowVersion: 'b2xk', usesPerCode: 100 });
});

test('staff of some cinemas only look: no save, no codes to download', async () => {
  useAuth.setState({
    me: { id: 1, permissions: { Vouchers: ['read', 'create', 'edit'] }, tenantWide: false } as never,
  });
  open('/vouchers/4', generated);
  expect(await screen.findByText('4990 generated codes')).toBeInTheDocument();
  for (const name of ['Save', 'Deactivate', 'Download codes', 'Generate more codes'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Name')).toBeDisabled();
});
