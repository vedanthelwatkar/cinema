import { afterEach, describe, expect, test, vi } from 'vitest';
import { apiFetch, ApiError, refreshAccessToken, tokenStore } from './http';
import { shouldRetry } from './queryClient';

const ended = vi.fn();
tokenStore.onSessionEnded(ended);

afterEach(() => {
  vi.unstubAllGlobals();
  ended.mockClear();
  tokenStore.endSession();
});

// R30: a proxy error page or a dropped connection must not crash parsing or log the user out.
describe('apiFetch error handling', () => {
  test('a non-JSON error page (502 from a proxy) → ApiError with its status, not a SyntaxError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Bad Gateway</html>', { status: 502 })),
    );
    const err = await apiFetch('/api/admin/cinemas').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
  });

  test('a 401 whose refresh fails on the network keeps the session (no sign-out)', async () => {
    tokenStore.set('old');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/auth/refresh')) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'x' } }), {
          status: 401,
        });
      }),
    );
    await expect(apiFetch('/api/admin/cinemas')).rejects.toBeInstanceOf(ApiError);
    expect(ended).not.toHaveBeenCalled();
  });

  test('a 401 whose refresh is refused (401) ends the session', async () => {
    tokenStore.set('old');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'x' } }), { status: 401 }),
      ),
    );
    await expect(apiFetch('/api/admin/cinemas')).rejects.toBeInstanceOf(ApiError);
    expect(ended).toHaveBeenCalledTimes(1);
  });
});

const jwt = (claims: Record<string, unknown>) =>
  `h.${btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.s`;
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('refresh safety (A82, A85, A7.3, A7.7)', () => {
  test('a refresh that finishes after sign-out does not bring the token back', async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((r) => (answer = r))),
    );
    const pending = refreshAccessToken();
    await Promise.resolve();
    tokenStore.endSession();
    answer(ok({ accessToken: jwt({ sub: '1', tid: 10 }) }));
    expect(await pending).toBe(false);
    expect(tokenStore.get()).toBeNull();
  });

  test('a refreshed token for another user or tenant ends the session', async () => {
    tokenStore.set('mine');
    tokenStore.setIdentity({ sub: '1', tid: 10 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ok({ accessToken: jwt({ sub: '2', tid: 11 }) })),
    );
    expect(await refreshAccessToken()).toBe(false);
    expect(tokenStore.get()).toBeNull();
    tokenStore.setIdentity({ sub: '1', tid: 10 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ok({ accessToken: jwt({ sub: '1', tid: 10 }) })),
    );
    expect(await refreshAccessToken()).toBe(true);
  });

  test('a 200 without an access token is not a sign-in', async () => {
    tokenStore.set('old');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ok({ unexpected: true })),
    );
    expect(await refreshAccessToken()).toBe(false);
    expect(tokenStore.get()).toBe('old');
  });

  test('the refresh request carries a timeout signal', async () => {
    const f = vi.fn(async () => ok({ accessToken: jwt({ sub: '1', tid: null }) }));
    vi.stubGlobal('fetch', f);
    await refreshAccessToken();
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].signal).toBeInstanceOf(AbortSignal);
  });

  test('A7: refresh and bodiless posts (logout) declare JSON, which the server requires', async () => {
    const f = vi.fn(async () => ok({ accessToken: jwt({ sub: '1', tid: null }) }));
    vi.stubGlobal('fetch', f);
    await refreshAccessToken();
    const refreshInit = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(new Headers(refreshInit.headers).get('Content-Type')).toBe('application/json');
    f.mockImplementation(async () => new Response(null, { status: 204 }));
    await apiFetch('/api/admin/auth/logout', { method: 'POST' });
    const logoutInit = (f.mock.calls[1] as unknown as [string, RequestInit])[1];
    expect(new Headers(logoutInit.headers).get('Content-Type')).toBe('application/json');
  });

  test('a 401 for a token another request already replaced retries without a second refresh', async () => {
    tokenStore.set('old');
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        urls.push(url);
        const auth = new Headers(init.headers).get('Authorization');
        if (auth === 'Bearer old') {
          tokenStore.set('new'); // a parallel request refreshed meanwhile
          return new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'x' } }), {
            status: 401,
          });
        }
        return ok({ items: [] });
      }),
    );
    await apiFetch('/api/admin/cinemas');
    expect(urls).toEqual(['/api/admin/cinemas', '/api/admin/cinemas']);
  });

  test('queries do not retry 4xx answers; network errors get one retry', () => {
    expect(shouldRetry(0, new ApiError(404, null))).toBe(false);
    expect(shouldRetry(0, new ApiError(422, null))).toBe(false);
    expect(shouldRetry(0, new ApiError(503, null))).toBe(true);
    expect(shouldRetry(0, new TypeError('Failed to fetch'))).toBe(true);
    expect(shouldRetry(1, new TypeError('Failed to fetch'))).toBe(false);
  });
});

describe('a request that outlives its session (FE-10)', () => {
  const unauthorised = () =>
    new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'x' } }), { status: 401 });

  test('its 401 neither signs the next user out nor repeats the request as them', async () => {
    let answer!: (r: Response) => void;
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        urls.push(url);
        return new Promise<Response>((r) => (answer = r));
      }),
    );
    tokenStore.set('first');
    const late = apiFetch('/api/admin/cinemas').catch((e: unknown) => e);
    tokenStore.endSession();
    tokenStore.set('second');
    answer(unauthorised());
    expect(await late).toBeInstanceOf(ApiError);
    expect(urls).toEqual(['/api/admin/cinemas']);
    expect(ended).not.toHaveBeenCalled();
    expect(tokenStore.get()).toBe('second');
  });

  test("a new session does not take the previous session's refresh", async () => {
    const answers: ((r: Response) => void)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((r) => answers.push(r))),
    );
    const old = refreshAccessToken();
    tokenStore.endSession();
    const fresh = refreshAccessToken();
    expect(answers).toHaveLength(2);
    answers[1]!(ok({ accessToken: 'new' }));
    expect(await fresh).toBe(true);
    answers[0]!(ok({ accessToken: 'old' }));
    expect(await old).toBe(false);
    expect(tokenStore.get()).toBe('new');
  });
});
