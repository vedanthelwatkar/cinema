import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../api/generated/backoffice', () => ({
  getApiAdminAuthMe: vi.fn(),
  postApiAdminAuthLogin: vi.fn(),
  postApiAdminAuthLogout: vi.fn(async () => {
    throw new Error('offline');
  }),
}));

import { queryClient } from '../api/queryClient';
import { useAuth } from './store';

// R5: on a shared box-office PC the next user must not see the previous user's cached data.
describe('auth store clears the query cache', () => {
  beforeEach(() => {
    queryClient.setQueryData(['cinemas'], [{ id: 1, name: 'Previous user’s cinema' }]);
    useAuth.setState({ status: 'authenticated', me: null });
  });

  test('logout clears it, even when the logout call fails', async () => {
    await useAuth
      .getState()
      .logout()
      .catch(() => {});
    expect(queryClient.getQueryData(['cinemas'])).toBeUndefined();
    expect(useAuth.getState().status).toBe('anonymous');
  });

  test('a session that ends (refresh refused) clears it', () => {
    useAuth.getState().sessionEnded();
    expect(queryClient.getQueryData(['cinemas'])).toBeUndefined();
  });
});
