import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import { PaymentAccountsPage } from './PaymentAccountsPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const account = {
  id: 4,
  companyId: null,
  provider: 'CASHFREE',
  environment: 'SANDBOX',
  appId: 'APP-1',
  isActive: true,
  isInUse: true,
  createdAtUtc: '2026-12-24T13:00:00.000Z',
  updatedAtUtc: '2026-12-24T13:00:00.000Z',
  rowVersion: 'AAAAAAAAB9E=',
};

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

/** Renders the page; `answer` handles the writes. */
function open(answer: (url: string, body: unknown) => Response = () => json(200, account)) {
  const writes: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body: unknown = JSON.parse(String(init.body));
        writes.push({ url, body });
        return answer(url, body);
      }
      const items = url.startsWith('/api/admin/payment-accounts') ? [account] : [];
      return json(200, { items, page: 1, pageSize: 25, total: items.length });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <MemoryRouter>
          <PaymentAccountsPage />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  return writes;
}

test('an account for every company: the key is sent once, and a refusal stays on the form', async () => {
  let refused = true;
  const writes = open(() => {
    if (!refused) return json(201, account);
    refused = false;
    return json(409, {
      error: {
        code: 'CONFLICT',
        message: 'This company already has a payment account in use.',
        requestId: 'r',
      },
    });
  });
  expect(await screen.findByText('APP-1')).toBeInTheDocument();
  expect(screen.getByText('Test')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Add account' }));
  const dialog = within(await screen.findByRole('dialog'));
  await userEvent.click(dialog.getByRole('radio', { name: /every company/i }));
  await userEvent.type(dialog.getByLabelText('App ID'), 'APP-2');
  await userEvent.type(dialog.getByLabelText('Secret key'), 'top-secret');
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText(/already has a payment account/)).toBeInTheDocument();
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual({
    url: '/api/admin/payment-accounts',
    body: { companyId: null, appId: 'APP-2', secretKey: 'top-secret' },
  });
  expect(document.body.innerHTML).not.toContain('top-secret');
});

test('one company needs a company; a new key and a stop name the version they saw', async () => {
  const writes = open();
  await userEvent.click(await screen.findByRole('button', { name: 'Add account' }));
  await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }));
  expect((await screen.findAllByText(/required/i)).length).toBeGreaterThan(2);
  expect(writes).toEqual([]);
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

  await userEvent.click(screen.getByRole('button', { name: 'Change key' }));
  const dialog = within(await screen.findByRole('dialog'));
  await userEvent.type(dialog.getByLabelText('Secret key'), 'new-secret');
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
  await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes).toEqual([
    {
      url: '/api/admin/payment-accounts/4/change-key',
      body: { rowVersion: account.rowVersion, secretKey: 'new-secret' },
    },
    { url: '/api/admin/payment-accounts/4/deactivate', body: { rowVersion: account.rowVersion } },
  ]);
});

test('staff of some cinemas only look', async () => {
  useAuth.setState({
    me: { id: 1, permissions: { Settings: ['read', 'create', 'edit'] }, tenantWide: false } as never,
  });
  open();
  expect(await screen.findByText('APP-1')).toBeInTheDocument();
  for (const name of ['Add account', 'Change key', 'Deactivate'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
});
