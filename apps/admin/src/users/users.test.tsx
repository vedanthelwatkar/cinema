import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { tokenStore } from '../api/http';
import { useAuth } from '../auth/store';
import type { Grid } from './permissions';
import { MODULES_COMPLETE, toggle } from './permissions';
import { PermissionGrid, RolesPage } from './RolesPage';
import { userListParams, UsersPage } from './UsersPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  cleanup(); // unmount before resetting the auth store, or the page re-renders outside act (A72)
  vi.unstubAllGlobals();
  tokenStore.set(null);
  useAuth.setState({ me: null });
});

function wrap(url: string, path: string, el: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AntApp>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path={path} element={el} />
          </Routes>
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
}

const ME = {
  id: 1,
  email: 'admin@a.test',
  name: 'Admin',
  isPlatformAdmin: false,
  tenantId: 1,
  roles: ['site_admin'],
  tenantWide: true,
  permissions: {
    Users: ['read', 'create', 'edit'],
    Roles: ['read', 'create', 'edit', 'delete'],
    Screens: ['read'],
  },
};

describe('permission grid', () => {
  test('create/edit/delete pull in read; clearing read clears the module', () => {
    expect(MODULES_COMPLETE).toBe(true);
    let g = toggle({}, 'Screens', 'edit', true);
    expect(g).toEqual({ Screens: ['read', 'edit'] });
    g = toggle(g, 'Screens', 'delete', true);
    expect(g).toEqual({ Screens: ['read', 'edit', 'delete'] });
    expect(toggle({}, 'Tax', 'create', true)).toEqual({ Tax: ['read', 'create'] });
    g = toggle(g, 'Screens', 'edit', false);
    expect(g).toEqual({ Screens: ['read', 'delete'] });
    expect(toggle(g, 'Screens', 'read', false)).toEqual({});
  });

  test('the box in a heading sets the whole column, only where you hold the permission', async () => {
    let grid: Grid = {};
    function Editor() {
      const [value, setValue] = useState<Grid>({ Screens: ['read'] });
      grid = value;
      return <PermissionGrid value={value} onChange={setValue} disabled={false} mine={ME.permissions} />;
    }
    render(<Editor />);
    const column = (name: string) => screen.getByRole('checkbox', { name: `${name} for every module` });
    expect(column('Read')).toBePartiallyChecked();
    await userEvent.click(column('Edit'));
    expect(grid).toEqual({ Screens: ['read'], Users: ['read', 'edit'], Roles: ['read', 'edit'] });
    expect(column('Edit')).toBeChecked();
    expect(column('Read')).toBeChecked(); // edit pulled in read
    await userEvent.click(column('Edit'));
    expect(grid).toEqual({ Screens: ['read'], Users: ['read'], Roles: ['read'] });
    await userEvent.click(column('Read'));
    expect(grid).toEqual({});
  });
});

describe('RolesPage', () => {
  test('D99: New role needs create and access to every cinema', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, { items: [], page: 1, pageSize: 25, total: 0 })),
    );
    const offered = (me: object) => {
      useAuth.setState({ me: { ...ME, ...me } as never });
      const page = wrap('/roles', '/roles', <RolesPage />);
      const found = screen.queryByRole('button', { name: 'New role' }) !== null;
      page.unmount();
      return found;
    };
    expect(offered({ permissions: { Roles: ['read', 'create'] } })).toBe(true);
    expect(offered({ permissions: { Roles: ['read', 'edit'] } })).toBe(false);
    expect(offered({ permissions: { Roles: ['read', 'create'] }, tenantWide: false })).toBe(false);
  });

  test('a role that can do more than you is read-only: the server refuses any change to it', async () => {
    useAuth.setState({ me: ME as never });
    const stronger = {
      id: 9,
      name: 'tax_team',
      isSystem: false,
      permissions: { Screens: ['read'], Tax: ['read'] },
      rowVersion: 'AAAAAAAAB9E=',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      updatedAtUtc: '2026-12-01T00:00:00.000Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, { items: [stronger], page: 1, pageSize: 25, total: 1 })),
    );
    wrap('/roles', '/roles', <RolesPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'View' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText(/permissions you don't hold/)).toBeInTheDocument();
    for (const name of ['Tax read', 'Screens read'])
      expect(within(drawer).getByRole('checkbox', { name })).toBeDisabled();
    expect(within(drawer).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  test('system roles open read-only; custom role save sends the grid; cells you lack are greyed', async () => {
    useAuth.setState({ me: ME as never });
    const custom = {
      id: 8,
      name: 'night_shift',
      isSystem: false,
      permissions: { Screens: ['read'] },
      rowVersion: 'AAAAAAAAB9E=',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      updatedAtUtc: '2026-12-01T00:00:00.000Z',
    };
    const system = {
      ...custom,
      id: 2,
      name: 'box_office',
      isSystem: true,
      permissions: { Bookings: ['read'] },
    };
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body as string | undefined });
        if (method === 'GET' && url.startsWith('/api/admin/roles?'))
          return json(200, { items: [system, custom], page: 1, pageSize: 25, total: 2 });
        if (method === 'PUT') return json(200, custom);
        return json(404, { error: { code: 'NOT_FOUND', message: 'x' } });
      }),
    );
    wrap('/roles', '/roles', <RolesPage />);
    expect(await screen.findByText('night_shift')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'View' }));
    let drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('System roles are read-only.')).toBeInTheDocument();
    expect(within(drawer).getByRole('checkbox', { name: 'Bookings read' })).toBeDisabled();
    expect(within(drawer).queryByRole('button', { name: 'Save' })).toBeNull();
    await userEvent.click(within(drawer).getByRole('button', { name: 'Close' }));

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    drawer = await screen.findByRole('dialog', { name: 'Edit role' });
    // The caller holds Users:edit but not Movies at all.
    expect(within(drawer).getByRole('checkbox', { name: 'Movies read' })).toBeDisabled();
    await userEvent.click(within(drawer).getByRole('checkbox', { name: 'Users edit' }));
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe('/api/admin/roles/8');
    expect(JSON.parse(put.body!)).toEqual({
      name: 'night_shift',
      permissions: { Screens: ['read'], Users: ['read', 'edit'] },
      rowVersion: 'AAAAAAAAB9E=',
    });
  });
});

describe('UsersPage', () => {
  test('URL filters are typed; unknown values dropped', () => {
    expect(userListParams(new URLSearchParams('q=an&status=ACTIVE&roleId=4&page=2&evil=1'))).toEqual({
      page: 2,
      pageSize: 25,
      q: 'an',
      status: 'ACTIVE',
      roleId: 4,
    });
    expect(userListParams(new URLSearchParams('status=DELETED'))).toEqual({ page: 1, pageSize: 25 });
  });

  test('your own record locks roles/cinemas/status; another user saves roles with their rowVersion', async () => {
    useAuth.setState({ me: ME as never });
    const user = (id: number, name: string) => ({
      id,
      name,
      email: `${name.toLowerCase()}@a.test`,
      mobile: null,
      status: 'ACTIVE',
      lastLoginAtUtc: null,
      lockedUntilUtc: null,
      roles: [{ id: 3, name: 'usher', isSystem: true }],
      cinemaIds: [100],
      rowVersion: `AAAAAAAAB9${id}=`,
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      updatedAtUtc: '2026-12-01T00:00:00.000Z',
    });
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body as string | undefined });
        if (method === 'GET' && url.startsWith('/api/admin/users?'))
          return json(200, { items: [user(1, 'Admin'), user(5, 'Ravi')], page: 1, pageSize: 25, total: 2 });
        if (method === 'GET' && url === '/api/admin/users/assignable-roles')
          return json(200, {
            items: [
              { id: 3, name: 'usher', isSystem: true },
              { id: 4, name: 'box_office', isSystem: true },
            ],
          });
        if (method === 'GET' && url.startsWith('/api/admin/users/')) {
          const id = Number(url.split('/').pop());
          return json(200, user(id, id === 1 ? 'Admin' : 'Ravi'));
        }
        if (method === 'GET' && url.startsWith('/api/admin/roles?'))
          return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
        if (method === 'GET' && url.startsWith('/api/admin/cinemas?'))
          return json(200, {
            items: [{ id: 100, code: 'C1', name: 'Andheri' }],
            page: 1,
            pageSize: 100,
            total: 1,
          });
        if (method === 'PUT') return json(200, user(5, 'Ravi'));
        return json(404, { error: { code: 'NOT_FOUND', message: 'x' } });
      }),
    );
    wrap('/users?status=ACTIVE', '/users', <UsersPage />);
    expect(await screen.findByText('Ravi')).toBeInTheDocument();
    expect(calls.find((c) => c.url.startsWith('/api/admin/users?'))!.url).toContain('status=ACTIVE');

    const rows = screen.getAllByRole('button', { name: 'Open' });
    await userEvent.click(rows[0]!);
    let drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText(/This is you/)).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Deactivate' })).toBeDisabled();
    expect(within(drawer).queryByRole('button', { name: 'Set password' })).toBeNull();
    await userEvent.click(within(drawer).getByRole('button', { name: 'Close' }));

    await userEvent.click(rows[1]!);
    drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText('Ravi')).toBeInTheDocument();
    await userEvent.click(await within(drawer).findByRole('tab', { name: 'Roles' }));
    await userEvent.click(await within(drawer).findByRole('checkbox', { name: /box_office/ }));
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save roles' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe('/api/admin/users/5/roles');
    expect(JSON.parse(put.body!)).toEqual({ rowVersion: 'AAAAAAAAB95=', roleIds: [3, 4] });
  });
});

describe('UsersPage: parts save on their own; permissions gate the controls', () => {
  const ravi = {
    id: 5,
    name: 'Ravi',
    email: 'ravi@a.test',
    mobile: null,
    status: 'ACTIVE',
    lastLoginAtUtc: null,
    lockedUntilUtc: null,
    roles: [{ id: 3, name: 'usher', isSystem: true }],
    cinemaIds: [],
    rowVersion: 'AAAAAAAAB95=',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    updatedAtUtc: '2026-12-01T00:00:00.000Z',
  };
  const serve = () => {
    const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body ? JSON.parse(init.body as string) : {} });
        const usher = { id: 3, name: 'usher', isSystem: true };
        if (method === 'PUT') return json(200, { ...ravi, rowVersion: 'AAAAAAAAB96=' });
        if (url.startsWith('/api/admin/users?'))
          return json(200, { items: [ravi], page: 1, pageSize: 25, total: 1 });
        if (url === '/api/admin/users/assignable-roles') return json(200, { items: [usher] });
        if (url === '/api/admin/users/5') return json(200, ravi);
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    return calls;
  };

  test('saving roles keeps an unsaved name, and the next save sends the new version', async () => {
    useAuth.setState({ me: ME as never });
    const calls = serve();
    wrap('/users', '/users', <UsersPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
    const drawer = await screen.findByRole('dialog');
    const name = within(drawer).getByLabelText('Name');
    await waitFor(() => expect(name).toBeEnabled());
    await userEvent.type(name, ' K');
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Roles' }));
    await userEvent.click(await within(drawer).findByRole('button', { name: 'Save roles' }));
    expect(await screen.findByText('Roles saved')).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Details' }));
    expect(name).toHaveValue('Ravi K');
    // AntD keeps the spinner's label for a moment after a save
    const save = within(drawer).getByRole('button', { name: /^(loading )?Save$/ });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'PUT')[1]!.body).toMatchObject({
      name: 'Ravi K',
      rowVersion: 'AAAAAAAAB96=',
    });
  });

  test('without Roles:read the role filter offers the assignable roles', async () => {
    useAuth.setState({ me: { ...ME, permissions: { Users: ['read', 'create', 'edit'] } } as never });
    const calls = serve();
    wrap('/users', '/users', <UsersPage />);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Role' }));
    expect(await screen.findByRole('option', { name: 'usher' })).toBeInTheDocument();
    expect(calls.some((c) => c.url.startsWith('/api/admin/roles'))).toBe(false);
  });

  test('set password: a policy refusal lands on the field; saving sends rowVersion and keeps other unsaved edits', async () => {
    useAuth.setState({ me: ME as never });
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url === '/api/admin/users/5/reset-password') {
          sent.push(JSON.parse(init.body as string));
          if (sent.length === 1)
            return json(400, {
              error: {
                code: 'VALIDATION_ERROR',
                message: 'x',
                details: [{ path: 'body.newPassword', message: 'Password is too common.' }],
              },
            });
          return json(200, { ...ravi, rowVersion: 'AAAAAAAAB97=' });
        }
        if (url.startsWith('/api/admin/users?'))
          return json(200, { items: [ravi], page: 1, pageSize: 25, total: 1 });
        if (url === '/api/admin/users/5') return json(200, ravi);
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    wrap('/users', '/users', <UsersPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
    const drawer = await screen.findByRole('dialog');
    const name = within(drawer).getByLabelText('Name');
    await waitFor(() => expect(name).toBeEnabled());
    await userEvent.type(name, ' K');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Set password' }));
    // antd gives every dialog the same title id in tests, so find this one by its title text
    const title = await screen.findByText('Set password for Ravi');
    const dialog = title.closest<HTMLElement>('[role="dialog"]')!;
    const field = within(dialog).getByLabelText('New password');
    expect(field).toHaveAttribute('type', 'password'); // hidden until the eye is used
    await userEvent.type(field, 'password123');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save password' }));
    expect(await within(dialog).findByText('Password is too common.')).toBeInTheDocument();
    await waitFor(() => expect(field).toBeEnabled());
    await userEvent.clear(field);
    await userEvent.type(field, 'a better passphrase');
    await userEvent.click(within(dialog).getByRole('button', { name: /Save password$/ }));
    expect(await screen.findByText('Password set')).toBeInTheDocument();
    expect(sent[1]).toEqual({ newPassword: 'a better passphrase', rowVersion: 'AAAAAAAAB95=' });
    expect(name).toHaveValue('Ravi K');
  });

  test('new user: the password is required and sent', async () => {
    useAuth.setState({ me: ME as never });
    const calls = serve();
    wrap('/users', '/users', <UsersPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'New user' }));
    const drawer = await screen.findByRole('dialog');
    await userEvent.type(within(drawer).getByLabelText('Name'), 'Asha');
    await userEvent.type(within(drawer).getByLabelText('Email'), 'asha@a.test');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Create user' }));
    expect(await within(drawer).findByText('Password is required')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await userEvent.type(within(drawer).getByLabelText('Password'), 'ashas passphrase');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/admin/users',
      body: { name: 'Asha', email: 'asha@a.test', password: 'ashas passphrase' },
    });
  });

  test('without Users:edit nothing can be changed', async () => {
    useAuth.setState({ me: { ...ME, permissions: { Users: ['read'] } } as never });
    serve();
    wrap('/users', '/users', <UsersPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
    const drawer = await screen.findByRole('dialog');
    await within(drawer).findByText('Ravi');
    expect(screen.queryByRole('button', { name: 'New user' })).not.toBeInTheDocument();
    for (const name of ['Save', 'Deactivate', 'Set password'])
      expect(within(drawer).queryByRole('button', { name })).not.toBeInTheDocument();
  });
});
