import { beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getApiAdminAuthMe: vi.fn(),
  postApiAdminAuthLogin: vi.fn(),
  postApiAdminAuthLogout: vi.fn(),
}));
vi.mock('../api/generated/backoffice', () => api);

import { queryClient } from '../api/queryClient';
import { tokenStore } from '../api/http';
import { LOGOUT_PENDING_KEY, useAuth } from './store';

const me = {
  id: 1,
  tenantId: 10,
  email: 'a@x.test',
  name: 'A',
  isPlatformAdmin: false,
  tenantWide: true,
  roles: [],
  permissions: {},
};

beforeEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  api.postApiAdminAuthLogout.mockReset().mockResolvedValue({ status: 204 });
  api.getApiAdminAuthMe.mockReset().mockResolvedValue({ status: 200, data: me });
  api.postApiAdminAuthLogin.mockReset().mockResolvedValue({ status: 200, data: { accessToken: 't' } });
  queryClient.setQueryData(['cinemas'], [{ id: 1, name: 'Previous user’s cinema' }]);
  tokenStore.set('t');
  useAuth.setState({ status: 'authenticated', me, logoutPending: false, ended: false });
});

// R5 / A82: on a shared box-office PC the next user must see nothing of the previous one.
describe('sign-out', () => {
  test('clears token, cache and state before the server answers', async () => {
    let answer!: () => void;
    api.postApiAdminAuthLogout.mockReturnValue(new Promise<void>((r) => (answer = r)));
    const done = useAuth.getState().logout();
    expect(tokenStore.get()).toBeNull();
    expect(queryClient.getQueryData(['cinemas'])).toBeUndefined();
    expect(useAuth.getState().status).toBe('anonymous');
    answer();
    await done;
    expect(useAuth.getState().logoutPending).toBe(false);
  });

  test('A7.2: a sign-out the server never got is remembered, and the next page load signs out instead of resuming', async () => {
    api.postApiAdminAuthLogout.mockRejectedValue(new TypeError('offline'));
    await expect(useAuth.getState().logout()).resolves.toBeUndefined();
    expect(useAuth.getState().logoutPending).toBe(true);
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBe('1');

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await useAuth.getState().bootstrap();
    expect(fetchSpy).not.toHaveBeenCalled(); // no refresh into the previous session
    expect(useAuth.getState().status).toBe('anonymous');

    api.postApiAdminAuthLogout.mockResolvedValue({ status: 204 });
    expect(await useAuth.getState().retryLogout()).toBe(true);
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
  });

  test('a session that ends (refresh refused) clears the cache', () => {
    useAuth.getState().sessionEnded();
    expect(queryClient.getQueryData(['cinemas'])).toBeUndefined();
    expect(useAuth.getState().ended).toBe(true);
  });

  test('A7.3: signing out in another tab signs this tab out', async () => {
    const other = new BroadcastChannel('cbp-admin-auth');
    other.postMessage({ type: 'ended' });
    await vi.waitFor(() => expect(useAuth.getState().status).toBe('anonymous'));
    other.close();
  });

  test('A7.3: another user signing in in another tab signs this tab out; the same user does not', async () => {
    const other = new BroadcastChannel('cbp-admin-auth');
    other.postMessage({ type: 'login', sub: '1', tid: 10 });
    await new Promise((r) => setTimeout(r, 30));
    expect(useAuth.getState().status).toBe('authenticated');
    other.postMessage({ type: 'login', sub: '2', tid: 11 });
    await vi.waitFor(() => expect(useAuth.getState().status).toBe('anonymous'));
    other.close();
  });
});

describe('sign-in', () => {
  test('A82: a failed /me after login drops the token; login starts from an empty cache', async () => {
    useAuth.setState({ status: 'anonymous', me: null });
    api.getApiAdminAuthMe.mockRejectedValue(new Error('500'));
    await expect(useAuth.getState().login('a@x.test', 'pw')).rejects.toThrow();
    expect(tokenStore.get()).toBeNull();
    expect(queryClient.getQueryData(['cinemas'])).toBeUndefined();
  });
});
