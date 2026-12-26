import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { NAV, visibleNav } from './nav';
import type { MePermissionsItem } from './api/generated/backoffice';
import { apiFetch, refreshAccessToken, tokenStore } from './api/http';
import { App } from './App';
import { AppLayout } from './layout/AppLayout';
import { useUnsaved } from './lib/unsaved';
import { LoginPage } from './pages/LoginPage';
import { useAuth } from './auth/store';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

describe('navigation', () => {
  const read: MePermissionsItem[] = ['read'];
  const box = { isPlatformAdmin: false, permissions: { Dashboard: read, Bookings: read } };
  const taxClerk = { isPlatformAdmin: false, permissions: { Tax: read, Users: read } };

  test('staff see only what they can read; platform admin sees only Platform', () => {
    expect(visibleNav(box)).toEqual([]);
    expect(visibleNav(taxClerk).map((g) => g.label)).toEqual(['Tax Management', 'Users & Roles']);
    expect(visibleNav(taxClerk)[1]!.items.map((i) => i.label)).toEqual(['Users']);
    const platform = visibleNav({ isPlatformAdmin: true, permissions: {} });
    expect(platform.map((g) => g.label)).toEqual(['Platform']);
  });

  /** The app at this address, signed in; every request answers an empty list. */
  function openAs(me: object, path: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, { items: [], page: 1, pageSize: 25, total: 0 })),
    );
    const real = useAuth.getState();
    useAuth.setState({
      status: 'authenticated',
      me: { id: 1, name: 'Asha', tenantWide: true, ...me } as never,
      bootstrap: async () => {},
    });
    const view = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AntApp>
          <MemoryRouter initialEntries={[path]}>
            <App />
            <Where />
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
    return () => {
      view.unmount();
      useAuth.setState(real, true);
    };
  }

  test('"/" leads to the first entry the user may see, or says that there is none yet', async () => {
    let close = openAs(taxClerk, '/');
    expect(await screen.findByText('/tax')).toBeInTheDocument();
    close();
    close = openAs(box, '/');
    expect(await screen.findByText('Nothing here for your role yet')).toBeInTheDocument();
    close();
  });

  test('an address without a page, also of a screen not built yet, is "Not found"', async () => {
    for (const path of ['/vouchers', '/no/such/page']) {
      const close = openAs(taxClerk, path);
      expect(await screen.findByText('Not found')).toBeInTheDocument();
      close();
    }
  });

  test.each(NAV.flatMap((g) => g.items).map((i) => [i.path, i] as const))(
    'the menu entry %s has its page',
    async (path, item) => {
      const permissions = Object.fromEntries((item.modules ?? []).map((m) => [m, ['read']]));
      const close = openAs({ isPlatformAdmin: Boolean(item.platformOnly), permissions }, path);
      const main = screen.getByRole('main');
      await waitFor(() => expect(main.textContent).not.toBe(''), { timeout: 20_000 });
      expect(screen.queryByText('Not found')).not.toBeInTheDocument();
      close();
    },
    30_000,
  );
});

describe('http client', () => {
  test('concurrent 401s share ONE refresh, then retry with the new token', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push(url);
        if (url === '/api/admin/auth/refresh') {
          await new Promise((r) => setTimeout(r, 10));
          return json(200, { accessToken: 'new' });
        }
        const auth = new Headers(init.headers).get('Authorization');
        return auth === 'Bearer new'
          ? json(200, { ok: true })
          : json(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } });
      }),
    );
    tokenStore.set('old');
    const results = await Promise.all([
      apiFetch<{ data: unknown }>('/api/admin/a'),
      apiFetch<{ data: unknown }>('/api/admin/b'),
    ]);
    expect(results.map((r) => r.data)).toEqual([{ ok: true }, { ok: true }]);
    expect(calls.filter((c) => c === '/api/admin/auth/refresh')).toHaveLength(1);
    expect(tokenStore.get()).toBe('new');
  });

  test('failed refresh clears the token and surfaces the error code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } })),
    );
    tokenStore.set('old');
    expect(await refreshAccessToken()).toBe(false);
    expect(tokenStore.get()).toBeNull();
    await expect(apiFetch('/api/admin/a')).rejects.toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
  });
});

test('login page renders the form', () => {
  render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>,
  );
  expect(screen.getByRole('button', { name: /sign in/i })).toBeInTheDocument();
  expect(screen.getByLabelText('Email')).toBeInTheDocument();
});

function Where() {
  const l = useLocation();
  return <output>{l.pathname + l.search}</output>;
}

test('A7.8: after a session ends the next sign-in starts at "/"; a first visit keeps its deep link', async () => {
  useAuth.setState({ ended: false });
  const { unmount } = render(
    <MemoryRouter initialEntries={['/users?q=bob']}>
      <LoginPage />
      <Where />
    </MemoryRouter>,
  );
  expect(screen.getByRole('status')).toHaveTextContent('/users?q=bob');
  unmount();
  useAuth.setState({ ended: true });
  render(
    <MemoryRouter initialEntries={['/users?q=bob']}>
      <LoginPage />
      <Where />
    </MemoryRouter>,
  );
  await screen.findByText('/');
  expect(useAuth.getState().ended).toBe(false);
});

test('B21: a reload while the server is down offers Retry, not the sign-in page', async () => {
  const answers = [
    new Response('Bad Gateway', { status: 502 }),
    json(401, { error: { code: 'UNAUTHENTICATED' } }),
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => answers.shift()!),
  );
  render(
    <MemoryRouter>
      <App />
    </MemoryRouter>,
  );
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.queryByLabelText('Email')).toBeNull();
  await userEvent.click(retry);
  expect(await screen.findByLabelText('Email')).toBeInTheDocument();
});

test('B21: Sign out asks before unsaved edits are lost', async () => {
  const logout = vi.fn(async () => {});
  const real = useAuth.getState().logout;
  useAuth.setState({ logout });
  function Editor() {
    return <button onClick={useUnsaved().mark}>type</button>;
  }
  render(
    <AntApp>
      <MemoryRouter>
        <Routes>
          <Route element={<AppLayout />}>
            <Route path="/" element={<Editor />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </AntApp>,
  );
  const signOut = async () => {
    await userEvent.click(screen.getByRole('button', { name: /^Account of/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Sign out/ }));
  };
  const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  await userEvent.click(screen.getByRole('button', { name: 'type' }));
  await signOut();
  expect(logout).not.toHaveBeenCalled();
  await signOut();
  expect(logout).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledTimes(2);
  ask.mockRestore();
  cleanup();
  useAuth.setState({ logout: real });
});
