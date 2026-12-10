// Roles: system roles are read-only; custom roles are edited on a module × action grid. Cells the
// signed-in user doesn't hold are greyed (the server refuses granting beyond your own rights).
// Delete is refused by the server while any user holds the role.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Checkbox,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import type { Role, RolePage } from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { placeFieldErrors } from '../masters/useRecord';
import { useAuth } from '../auth/store';
import type { Grid } from './permissions';
import { ACTIONS, holds, MODULES, toggle } from './permissions';
import { validated } from '../lib/forms';

export function PermissionGrid({
  value,
  onChange,
  disabled,
  mine,
}: {
  value: Grid;
  onChange: (g: Grid) => void;
  disabled: boolean;
  mine?: Record<string, string[]>;
}) {
  return (
    <Table
      size="small"
      rowKey="module"
      pagination={false}
      dataSource={MODULES.map((module) => ({ module }))}
      columns={[
        { key: 'module', title: 'Module', dataIndex: 'module' },
        ...ACTIONS.map((action) => ({
          key: action,
          title: action.charAt(0).toUpperCase() + action.slice(1),
          render: (_: unknown, r: { module: string }) => (
            <Checkbox
              aria-label={`${r.module} ${action}`}
              checked={value[r.module]?.includes(action) ?? false}
              disabled={disabled || (!holds(mine, r.module, action) && !value[r.module]?.includes(action))}
              onChange={(e) => onChange(toggle(value, r.module, action, e.target.checked))}
            />
          ),
        })),
      ]}
    />
  );
}

export function RolesPage() {
  const qc = useQueryClient();
  const { message } = AntApp.useApp();
  const mine = useAuth((s) => s.me?.permissions) as Record<string, string[]> | undefined;
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['roles', 'list', page],
    queryFn: async () => (await api.listRoles({ page, pageSize: 25 })).data as RolePage,
  });
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const [grid, setGrid] = useState<Grid>({});
  const [stale, setStale] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<{ name: string }>();

  const open = (r: Role | 'new') => {
    setEditing(r);
    setGrid(r === 'new' ? {} : (r.permissions as Grid));
    setStale(false);
    setProblem(null);
    form.setFieldsValue({ name: r === 'new' ? '' : r.name });
  };
  const refresh = () => qc.invalidateQueries({ queryKey: ['roles'] });
  const readOnly = editing !== null && editing !== 'new' && editing.isSystem;

  const save = async () => {
    const v = await validated<{ name: string }>(form);
    if (!v) return;
    const { name } = v;
    setSaving(true);
    setProblem(null);
    try {
      const permissions = grid as api.CreateRoleBody['permissions'];
      if (editing === 'new') await api.createRole({ name, permissions });
      else if (editing)
        await api.updateRole(editing.id, { name, permissions, rowVersion: editing.rowVersion });
      void message.success('Role saved');
      setEditing(null);
      await refresh();
    } catch (err) {
      if (isStale(err)) setStale(true);
      else if (!placeFieldErrors(form, err)) setProblem(problemText(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (r: Role) => {
    try {
      await api.deleteRole(r.id, { rowVersion: r.rowVersion });
      void message.success(`Role ${r.name} deleted`);
    } catch (err) {
      void message.error(isStale(err) ? STALE_MESSAGE : problemText(err));
    }
    await refresh();
  };

  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 16 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Roles
        </Typography.Title>
        <Button type="primary" onClick={() => open('new')}>
          New role
        </Button>
      </Space>
      {list.error && <Alert type="error" showIcon title={describeError(list.error)} />}
      <Table<Role>
        rowKey="id"
        loading={list.isLoading}
        dataSource={list.data?.items ?? []}
        pagination={{ current: page, pageSize: 25, total: list.data?.total ?? 0, onChange: setPage }}
        columns={[
          { key: 'name', title: 'Name', dataIndex: 'name' },
          {
            key: 'system',
            title: '',
            render: (_, r) => (r.isSystem ? <Tag>System</Tag> : <Tag color="blue">Custom</Tag>),
          },
          { key: 'modules', title: 'Modules', render: (_, r) => Object.keys(r.permissions).length },
          {
            key: 'actions',
            title: '',
            render: (_, r) => (
              <Space>
                <Button type="link" onClick={() => open(r)}>
                  {r.isSystem ? 'View' : 'Edit'}
                </Button>
                {!r.isSystem && (
                  <Popconfirm title={`Delete role ${r.name}?`} onConfirm={() => void remove(r)}>
                    <Button type="link" danger>
                      Delete
                    </Button>
                  </Popconfirm>
                )}
              </Space>
            ),
          },
        ]}
      />
      <Drawer
        open={editing !== null}
        size="large"
        title={editing === 'new' ? 'New role' : readOnly ? 'System role' : 'Edit role'}
        onClose={() => setEditing(null)}
        destroyOnHidden
        extra={
          !readOnly && (
            <Space>
              <Button onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="primary" loading={saving} onClick={() => void save()}>
                Save
              </Button>
            </Space>
          )
        }
      >
        {stale && (
          <Alert
            type="warning"
            showIcon
            title={STALE_MESSAGE}
            style={{ marginBottom: 12 }}
            action={
              <Button
                onClick={() => {
                  setEditing(null);
                  void refresh();
                }}
              >
                Reload
              </Button>
            }
          />
        )}
        {readOnly && (
          <Alert type="info" showIcon title="System roles are read-only." style={{ marginBottom: 12 }} />
        )}
        {problem && <Alert type="error" showIcon title={problem} style={{ marginBottom: 12 }} />}
        <Form form={form} layout="vertical" disabled={readOnly}>
          <Form.Item
            name="name"
            label="Name"
            help="lower_snake_case, e.g. regional_manager"
            rules={[{ required: true, message: 'Name is required' }]}
          >
            <Input />
          </Form.Item>
        </Form>
        <PermissionGrid value={grid} onChange={setGrid} disabled={readOnly} mine={mine} />
      </Drawer>
    </>
  );
}

/** 400 details joined into one line (the grid has no field per cell); anything else as is. */
export function problemText(err: unknown): string {
  if (err instanceof ApiError && err.status === 400 && Array.isArray(err.details))
    return (err.details as { path?: string; message?: string }[])
      .map((x) => `${String(x.path).replace(/^body\./, '')} ${String(x.message)}`)
      .join('; ');
  return describeError(err);
}
