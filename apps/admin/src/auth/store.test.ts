import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getApiAdminAuthMe: vi.fn(),
  postApiAdminAuthLogin: vi.fn(),
  postApiAdminAuthLogout: vi.fn(),
}));
vi.mock('../api/generated/backoffice', () => api);

import { queryClient } from '../api/queryClient';
import { ApiError, tokenStore } from '../api/http';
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
  api.postApiAdminAuthLogin
    .mockReset()
    .mockResolvedValue({ status: 200, data: { accessToken: 't', user: { id: 1, tenantId: 10 } } });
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

/** navigator.locks as browsers have it: one holder at a time, in the order asked (jsdom has none). */
function stubLocks() {
  let last: Promise<unknown> = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_name: string, fn: () => Promise<unknown>) => {
        const mine = last.then(fn);
        last = mine.catch(() => {});
        return mine;
      },
    },
  });
}
const later = () => new Promise((r) => setTimeout(r, 20));

describe('B5: a late sign-out and the next person on a shared PC', () => {
  const next = { ...me, id: 2, email: 'b@x.test' };
  beforeEach(() => {
    stubLocks();
    api.postApiAdminAuthLogin.mockResolvedValue({
      status: 200,
      data: { accessToken: 'next', user: { id: 2, tenantId: 10 } },
    });
    api.getApiAdminAuthMe.mockResolvedValue({ status: 200, data: next });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'locks');
  });
  const signedInAsNext = () => {
    expect(useAuth.getState()).toMatchObject({ status: 'authenticated', me: next, logoutPending: false });
    expect(tokenStore.get()).toBe('next');
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
  };

  test.each(['answered', 'lost'])(
    'the sign-in is sent only after the sign-out in flight is %s, and stays',
    async (outcome) => {
      let settleLogout!: () => void;
      api.postApiAdminAuthLogout.mockReturnValue(
        new Promise<void>((ok, fail) => {
          settleLogout = () => (outcome === 'lost' ? fail(new TypeError('offline')) : ok());
        }),
      );
      const out = useAuth.getState().logout();
      expect(useAuth.getState().status).toBe('anonymous'); // at once
      const signIn = useAuth.getState().login('b@x.test', 'pw');
      await later();
      expect(api.postApiAdminAuthLogin).not.toHaveBeenCalled();
      settleLogout();
      await Promise.all([out, signIn]);
      signedInAsNext();
    },
  );

  test('a sign-out that waited behind a sign-in (another tab) leaves that session alone', async () => {
    let answer!: () => void;
    api.postApiAdminAuthLogin.mockReturnValue(
      new Promise((r) => {
        answer = () => r({ status: 200, data: { accessToken: 'next', user: { id: 2, tenantId: 10 } } });
      }),
    );
    const signIn = useAuth.getState().login('b@x.test', 'pw');
    await later();
    const out = useAuth.getState().logout();
    answer();
    await Promise.all([out, signIn]);
    expect(api.postApiAdminAuthLogout).not.toHaveBeenCalled();
    signedInAsNext();
  });

  test('Retry for a lost sign-out does nothing once someone signed in in another tab', async () => {
    api.postApiAdminAuthLogout.mockRejectedValue(new TypeError('offline'));
    await useAuth.getState().logout();
    expect(useAuth.getState().logoutPending).toBe(true);
    api.postApiAdminAuthLogout.mockClear();
    localStorage.removeItem(LOGOUT_PENDING_KEY); // what the other tab's sign-in does
    const other = new BroadcastChannel('cbp-admin-auth');
    other.postMessage({ type: 'login', sub: '2', tid: 10 });
    await vi.waitFor(() => expect(useAuth.getState().logoutPending).toBe(false));
    other.close();
    expect(await useAuth.getState().retryLogout()).toBe(true);
    expect(api.postApiAdminAuthLogout).not.toHaveBeenCalled();
  });

  test('a reload while the sign-out is on its way still signs out', () => {
    api.postApiAdminAuthLogout.mockReturnValue(new Promise(() => {}));
    void useAuth.getState().logout();
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBe('1');
  });
});

describe('page load (B21)', () => {
  const answerRefresh = (answer: () => Response) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer()),
    );
  const token = () => new Response(JSON.stringify({ accessToken: 't' }), { status: 200 });

  test.each([
    ['the server is down', () => new Response('Bad Gateway', { status: 502 }), 'unreachable'],
    ['the session is over', () => new Response('{}', { status: 401 }), 'anonymous'],
  ])('%s → %s', async (_what, answer, status) => {
    answerRefresh(answer);
    await useAuth.getState().bootstrap();
    expect(useAuth.getState().status).toBe(status);
  });

  test('the server goes away before it names the user: Retry signs in', async () => {
    answerRefresh(token);
    api.getApiAdminAuthMe.mockRejectedValueOnce(new ApiError(503, null));
    await useAuth.getState().bootstrap();
    expect(useAuth.getState().status).toBe('unreachable');
    await useAuth.getState().bootstrap();
    expect(useAuth.getState().status).toBe('authenticated');
  });
});
