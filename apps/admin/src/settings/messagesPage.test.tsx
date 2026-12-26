import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import { MessagesPage } from './MessagesPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

function open(answer?: () => Response) {
  const writes: { url: string; body: unknown }[] = [];
  const items = [
    { kind: 'BOOKING_CONFIRMED', enabled: true },
    { kind: 'BOOKING_CANCELLED', enabled: true },
    { kind: 'PAYMENT_RETURNED', enabled: false },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { enabled: boolean };
        writes.push({ url, body });
        if (answer) return answer();
        items.find((i) => url.endsWith(i.kind))!.enabled = body.enabled;
        return json(200, {});
      }
      if (url.includes('/preview'))
        return json(200, { subject: 'Your tickets', html: '<p>Hello</p><script>1</script>' });
      if (url.endsWith('/messages')) return json(200, { items });
      return json(200, { items: [], page: 1, pageSize: 25, total: 0 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AntApp>
        <MemoryRouter>
          <MessagesPage />
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  return writes;
}

test('switches one kind off; the others stay', async () => {
  const writes = open();
  const confirmed = await screen.findByRole('switch', { name: 'Booking confirmed' });
  expect(confirmed).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Payment returned' })).not.toBeChecked();
  await userEvent.click(confirmed);
  await waitFor(() => expect(confirmed).not.toBeChecked());
  expect(writes).toEqual([{ url: '/api/admin/messages/BOOKING_CONFIRMED', body: { enabled: false } }]);
  expect(screen.getByRole('switch', { name: 'Booking cancelled' })).toBeChecked();
});

test('a refusal is shown and the switch keeps the server’s value', async () => {
  open(() => json(403, { error: { code: 'FORBIDDEN', message: 'Head office only', requestId: 'r' } }));
  const confirmed = await screen.findByRole('switch', { name: 'Booking confirmed' });
  await userEvent.click(confirmed);
  await waitFor(() => expect(confirmed).toBeEnabled());
  expect(confirmed).toBeChecked();
});

test('the preview stands in a frame without any rights', async () => {
  open();
  await userEvent.click((await screen.findAllByRole('button', { name: 'Preview' }))[0]!);
  const frame = await screen.findByTitle('Email preview');
  expect(frame).toHaveAttribute('sandbox', '');
  expect(frame.getAttribute('srcdoc')).toContain('<p>Hello</p>');
  expect(screen.getByText('Your tickets')).toBeInTheDocument();
});

test('staff of some cinemas can look and preview, not switch', async () => {
  useAuth.setState({
    me: { id: 1, permissions: { Settings: ['read', 'edit'] }, tenantWide: false } as never,
  });
  open();
  expect(await screen.findByRole('switch', { name: 'Booking confirmed' })).toBeDisabled();
  expect(screen.getAllByRole('button', { name: 'Preview' })[0]).toBeEnabled();
});
