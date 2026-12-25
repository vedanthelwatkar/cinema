// Staff users (docs/frontend.md → Users & roles): list with search / status / role filters in the
// URL, and a drawer with Details, Roles and Cinemas tabs. Each tab saves on its own with the
// user's rowVersion; the answer carries the new version and resets only the saved part, so
// unsaved edits on the other tabs stay.
// The server decides who may change whom (self, cinema scope, roles beyond your own, last
// tenant admin); the UI only shows its answer.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Checkbox,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import type { RoleRef, RoleRefList, RolePage, User, UserDetail, UserPage } from '../api/generated/backoffice';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useAfterSave } from '../lib/afterSave';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { refs } from '../masters/resources';
import { useAuth } from '../auth/store';
import { useCan } from '../auth/useCan';
import { GuardedForm } from '../lib/GuardedForm';
import { pageParams, positiveInt, useLastRealPage, useListParams } from '../lib/listParams';
import { mayDiscard, useUnsaved } from '../lib/unsaved';
import { SearchBox } from '../masters/SearchBox';
import { validated } from '../lib/forms';
import { formatDateTime, STAFF_TZ } from '../lib/time';
import { RefMultiSelect } from '../masters/fields';
import { POLICY_HINT } from '../lib/policyHint';
import { SetPassword } from './SetPassword';

/** URL → list params (known keys only). */
export function userListParams(sp: URLSearchParams): api.ListUsersParams {
  const p: api.ListUsersParams = pageParams(sp);
  const q = sp.get('q');
  if (q) p.q = q;
  const status = sp.get('status');
  if (status === 'ACTIVE' || status === 'INACTIVE') p.status = status;
  const roleId = positiveInt(sp.get('roleId'));
  if (roleId) p.roleId = roleId;
  return p;
}

// Sign-in times are shown in IST with the zone named, never in the browser's own zone (A86).
const fmt = (utc: string | null) => (utc ? `${formatDateTime(utc, STAFF_TZ)} IST` : '—');

/** The roles this user may give; the server answers only those who may create or edit users. */
function useAssignable(enabled = true) {
  const canCreate = useCan('Users', 'create');
  const canEdit = useCan('Users', 'edit');
  return useQuery({
    enabled: enabled && (canCreate || canEdit),
    queryKey: ['assignable-roles'],
    queryFn: async () => ((await api.listAssignableRoles()).data as RoleRefList).items,
    staleTime: 60_000,
  });
}

const detailsOf = (u: UserDetail) => ({ name: u.name, email: u.email, mobile: u.mobile ?? '' });

/** Role checkboxes: assignable roles, plus roles the user holds that the caller can't assign (locked). */
function RoleChecks({
  value,
  onChange,
  held,
  disabled,
}: {
  value: number[];
  onChange: (v: number[]) => void;
  held: RoleRef[];
  disabled?: boolean;
}) {
  const assignable = useAssignable();
  const can = new Set((assignable.data ?? []).map((r) => r.id));
  const all = [...(assignable.data ?? []), ...held.filter((r) => !can.has(r.id))];
  return (
    <Checkbox.Group
      value={value}
      onChange={(v) => onChange(v as number[])}
      disabled={disabled}
      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
      options={all.map((r) => ({
        value: r.id,
        label: `${r.name}${r.isSystem ? '' : ' (custom)'}${can.has(r.id) ? '' : ' — you cannot change this role'}`,
        disabled: !can.has(r.id),
      }))}
    />
  );
}

function UserDrawer({
  id,
  onClose,
  onChanged,
}: {
  id: number | 'new';
  onClose: () => void;
  onChanged: () => void;
}) {
  const { message } = AntApp.useApp();
  const me = useAuth((s) => s.me);
  const [form] = Form.useForm();
  const [user, setUser] = useState<UserDetail | null>(null);
  const [roleIds, setRoleIds] = useState<number[]>([]);
  const [cinemaIds, setCinemaIds] = useState<number[]>([]);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(id !== 'new');
  const self = id !== 'new' && me?.id === id;
  const canEdit = useCan('Users', 'edit');
  const canCreate = useCan('Users', 'create');
  const canSave = id === 'new' ? canCreate : canEdit;
  const unsaved = { details: useUnsaved(), roles: useUnsaved(), cinemas: useUnsaved() };
  type Part = keyof typeof unsaved;

  /** Take a user the server sent: its version, and the values of the named parts only. */
  const show = (u: UserDetail, parts: Part[]) => {
    setUser(u);
    if (parts.includes('details')) form.setFieldsValue({ ...detailsOf(u), currentPassword: undefined });
    if (parts.includes('roles')) setRoleIds(u.roles.map((r) => r.id));
    if (parts.includes('cinemas')) setCinemaIds(u.cinemaIds);
    for (const p of parts) unsaved[p].clear();
  };

  const load = async () => {
    if (id === 'new') return;
    setLoading(true);
    try {
      show((await api.getUser(id)).data as UserDetail, ['details', 'roles', 'cinemas']);
      setStale(false);
    } catch (err) {
      void message.error(describeError(err));
    } finally {
      setLoading(false);
    }
  };

  // Load once per user id; load() itself only reads that id.
  useEffect(() => {
    void load();
    // oxlint-disable-next-line react/exhaustive-deps -- load is new on every render and reads only id
  }, [id]);

  /** Run a write; the user it returns replaces only what `parts` names. */
  const run = async (what: string, call: () => Promise<{ data: unknown }>, parts: Part[] | null) => {
    setBusy(true);
    try {
      const { data } = await call();
      void message.success(what);
      if (parts) show(data as UserDetail, parts);
      onChanged();
      return true;
    } catch (err) {
      if (isStale(err)) setStale(true);
      else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveDetails = async () => {
    const v = await validated<{
      name: string;
      email: string;
      mobile?: string;
      password?: string;
      currentPassword?: string;
    }>(form);
    if (!v) return;
    const body = { name: v.name, email: v.email, mobile: v.mobile || null };
    if (id === 'new') {
      const ok = await run(
        'User created',
        () => api.createUser({ ...body, password: v.password ?? '', roleIds, cinemaIds }),
        null,
      );
      if (ok) onClose();
    } else if (user)
      // user is null until loaded; the form is disabled meanwhile (A86)
      // Your own email change needs your current password (the server checks it, A2.1).
      await run(
        'User saved',
        () =>
          api.updateUser(id, {
            ...body,
            ...(self && v.currentPassword ? { currentPassword: v.currentPassword } : {}),
            rowVersion: user.rowVersion,
          }),
        ['details'],
      );
  };
  const pickRoles = (v: number[]) => {
    unsaved.roles.mark();
    setRoleIds(v);
  };
  const pickCinemas = (v: number[]) => {
    unsaved.cinemas.mark();
    setCinemaIds(v);
  };

  const details = (
    <GuardedForm
      form={form}
      unsaved={unsaved.details}
      style={{ maxWidth: 480 }}
      disabled={loading || busy || !canSave || (id !== 'new' && !user)}
    >
      <Form.Item name="name" label="Name" rules={[{ required: true, message: 'Name is required' }]}>
        <Input />
      </Form.Item>
      <Form.Item name="email" label="Email" rules={[{ required: true, message: 'Email is required' }]}>
        <Input type="email" />
      </Form.Item>
      <Form.Item name="mobile" label="Mobile">
        <Input />
      </Form.Item>
      {self && (
        <Form.Item
          name="currentPassword"
          label="Current password"
          extra="Needed only to change your own email."
        >
          <Input.Password autoComplete="current-password" />
        </Form.Item>
      )}
      {id === 'new' && (
        <>
          <Form.Item
            name="password"
            label="Password"
            extra={POLICY_HINT}
            rules={[{ required: true, message: 'Password is required' }]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item label="Roles">
            <RoleChecks value={roleIds} onChange={pickRoles} held={[]} />
          </Form.Item>
          <Form.Item
            label="Cinemas"
            extra="Needed for every role except tenant admin, accountant and report viewer, which see all cinemas."
          >
            <RefMultiSelect
              source={refs.cinema}
              ariaLabel="Cinemas"
              value={cinemaIds}
              onChange={pickCinemas}
            />
          </Form.Item>
        </>
      )}
      {canSave && (
        <Button type="primary" loading={busy} onClick={() => void saveDetails()}>
          {id === 'new' ? 'Create user' : 'Save'}
        </Button>
      )}
    </GuardedForm>
  );

  const locked = self || loading || busy || !canEdit;
  const tabs = [{ key: 'details', label: 'Details', children: details }];
  if (user && id !== 'new')
    tabs.push(
      {
        key: 'roles',
        label: 'Roles',
        children: (
          <Space orientation="vertical">
            <RoleChecks value={roleIds} onChange={pickRoles} held={user.roles} disabled={locked} />
            {canEdit && (
              <Button
                type="primary"
                disabled={self}
                loading={busy}
                onClick={() =>
                  void run(
                    'Roles saved',
                    () => api.replaceUserRoles(id, { rowVersion: user.rowVersion, roleIds }),
                    ['roles'],
                  )
                }
              >
                Save roles
              </Button>
            )}
          </Space>
        ),
      },
      {
        key: 'cinemas',
        label: 'Cinemas',
        children: (
          <Space orientation="vertical" style={{ width: '100%' }}>
            <Typography.Text type="secondary">
              Tenant admins, accountants and report viewers see every cinema; other roles see only these.
            </Typography.Text>
            <RefMultiSelect
              source={refs.cinema}
              ariaLabel="Assigned cinemas"
              disabled={locked}
              value={cinemaIds}
              onChange={pickCinemas}
            />
            {canEdit && (
              <Button
                type="primary"
                disabled={self}
                loading={busy}
                onClick={() =>
                  void run(
                    'Cinemas saved',
                    () => api.replaceUserCinemas(id, { rowVersion: user.rowVersion, cinemaIds }),
                    ['cinemas'],
                  )
                }
              >
                Save cinemas
              </Button>
            )}
          </Space>
        ),
      },
    );

  const active = user?.status === 'ACTIVE';
  return (
    <Drawer
      open
      size="large"
      title={id === 'new' ? 'New user' : (user?.name ?? 'User')}
      onClose={() => mayDiscard() && onClose()}
      destroyOnHidden
      extra={
        user &&
        canEdit &&
        id !== 'new' && (
          <Space>
            <Popconfirm
              title={active ? 'Deactivate this user? They are signed out everywhere.' : 'Activate this user?'}
              onConfirm={() =>
                void run(
                  active ? 'User deactivated' : 'User activated',
                  () => (active ? api.deactivateUser : api.activateUser)(id, { rowVersion: user.rowVersion }),
                  [],
                )
              }
              disabled={self}
            >
              <Button danger={active} disabled={self || busy}>
                {active ? 'Deactivate' : 'Activate'}
              </Button>
            </Popconfirm>
            {!self && (
              <SetPassword
                user={user}
                disabled={busy}
                onSaved={(u) => {
                  show(u, []);
                  onChanged();
                }}
                onStale={() => setStale(true)}
              />
            )}
          </Space>
        )
      }
    >
      {stale && (
        <Alert
          type="warning"
          showIcon
          title={STALE_MESSAGE}
          action={<Button onClick={() => void load()}>Reload</Button>}
          style={{ marginBottom: 12 }}
        />
      )}
      {self && (
        <Alert
          type="info"
          showIcon
          title="This is you: someone else must change your roles, cinemas or status."
          style={{ marginBottom: 12 }}
        />
      )}
      {user && (
        <Typography.Paragraph type="secondary">
          {user.status === 'ACTIVE' ? <Tag color="green">Active</Tag> : <Tag>Inactive</Tag>} Last sign-in{' '}
          {fmt(user.lastLoginAtUtc)}
          {user.lockedUntilUtc && <Tag color="orange">Locked until {fmt(user.lockedUntilUtc)}</Tag>}
        </Typography.Paragraph>
      )}
      <Tabs items={tabs} />
    </Drawer>
  );
}

export function UsersPage() {
  const { sp, setParam, pagination, correctPage } = useListParams();
  const canCreate = useCan('Users', 'create');
  const canReadRoles = useCan('Roles', 'read');
  const afterSave = useAfterSave();
  const params = userListParams(sp);
  const list = useQuery({
    queryKey: ['users', 'list', params],
    queryFn: async () => (await api.listUsers(params)).data as UserPage,
  });
  useLastRealPage(list.data, correctPage);
  // The role filter: every role, or for staff who can't read roles the ones they can assign.
  const allRoles = useQuery({
    enabled: canReadRoles,
    queryKey: ['roles', 'options'],
    queryFn: async () => ((await api.listRoles({ pageSize: 100 })).data as RolePage).items,
    staleTime: 60_000,
  });
  const assignable = useAssignable(!canReadRoles);
  const roles: { id: number; name: string }[] = (canReadRoles ? allRoles.data : assignable.data) ?? [];
  const [open, setOpen] = useState<number | 'new' | null>(null);

  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 16 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Users
        </Typography.Title>
        {canCreate && (
          <Button type="primary" onClick={() => setOpen('new')}>
            New user
          </Button>
        )}
      </Space>
      <Space wrap style={{ marginBottom: 16 }}>
        <SearchBox q={sp.get('q')} onSearch={(v) => setParam('q', v)} placeholder="Name or email" />
        <Select
          aria-label="Status"
          style={{ width: 140 }}
          value={sp.get('status') ?? 'all'}
          onChange={(v) => setParam('status', v === 'all' ? null : v)}
          options={[
            { value: 'all', label: 'All' },
            { value: 'ACTIVE', label: 'Active' },
            { value: 'INACTIVE', label: 'Inactive' },
          ]}
        />
        <Select
          aria-label="Role"
          allowClear
          placeholder="Role"
          style={{ width: 200 }}
          value={params.roleId}
          onChange={(v) => setParam('roleId', v ? String(v) : null)}
          options={roles.map((r) => ({ value: r.id, label: r.name }))}
        />
      </Space>
      {list.error && <Alert type="error" showIcon title={describeError(list.error)} />}
      <Table<User>
        rowKey="id"
        loading={list.isLoading}
        dataSource={list.data?.items ?? []}
        pagination={pagination(list.data)}
        columns={[
          { key: 'name', title: 'Name', dataIndex: 'name' },
          { key: 'email', title: 'Email', dataIndex: 'email' },
          {
            key: 'roles',
            title: 'Roles',
            render: (_, u) => u.roles.map((r) => <Tag key={r.id}>{r.name}</Tag>),
          },
          {
            key: 'status',
            title: 'Status',
            render: (_, u) => (u.status === 'ACTIVE' ? <Tag color="green">Active</Tag> : <Tag>Inactive</Tag>),
          },
          { key: 'last', title: 'Last sign-in', render: (_, u) => fmt(u.lastLoginAtUtc) },
          {
            key: 'open',
            title: '',
            render: (_, u) => (
              <Button type="link" onClick={() => setOpen(u.id)}>
                Open
              </Button>
            ),
          },
        ]}
      />
      {open !== null && (
        <UserDrawer id={open} onClose={() => setOpen(null)} onChanged={() => void afterSave('users')} />
      )}
    </>
  );
}
