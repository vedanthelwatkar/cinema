import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntApp } from 'antd';
import { tokenStore } from '../api/http';
import { ChangePassword } from './ChangePassword';
import { useAuth } from './store';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  tokenStore.set(null);
  useAuth.setState({ me: null });
});

test('a wrong current password lands on its field; success swaps the access token and closes', async () => {
  useAuth.setState({ me: { id: 1, tenantId: 1 } as never });
  tokenStore.set('old-token');
  const sent: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      expect(url).toBe('/api/admin/auth/change-password');
      sent.push(JSON.parse(init.body as string));
      return sent.length === 1
        ? json(400, {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'x',
              details: [{ path: 'body.currentPassword', message: 'is not your current password' }],
            },
          })
        : json(200, { accessToken: 'new-token', tokenType: 'Bearer', expiresIn: 900 });
    }),
  );
  render(
    <AntApp>
      <ChangePassword />
    </AntApp>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.type(within(dialog).getByLabelText('Current password'), 'old one');
  await userEvent.type(within(dialog).getByLabelText('New password'), 'a brand new passphrase');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Change password' }));
  expect(await within(dialog).findByText('is not your current password')).toBeInTheDocument();
  expect(tokenStore.get()).toBe('old-token');
  await waitFor(() => expect(within(dialog).getByLabelText('Current password')).toBeEnabled());
  await userEvent.type(within(dialog).getByLabelText('Current password'), '!');
  await userEvent.click(within(dialog).getByRole('button', { name: /Change password$/ }));
  expect(await screen.findByText(/Password changed/)).toBeInTheDocument();
  expect(sent[1]).toEqual({ currentPassword: 'old one!', newPassword: 'a brand new passphrase' });
  expect(tokenStore.get()).toBe('new-token');
});
