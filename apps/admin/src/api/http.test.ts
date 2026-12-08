import { afterEach, describe, expect, test, vi } from 'vitest';
import { apiFetch, ApiError, tokenStore } from './http';

const ended = vi.fn();
tokenStore.onSessionEnded(ended);

afterEach(() => {
  vi.unstubAllGlobals();
  ended.mockClear();
  tokenStore.set(null);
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
