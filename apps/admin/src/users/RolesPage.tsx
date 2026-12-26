// Roles: system roles are read-only; custom roles are edited on a module × action grid. Cells the
// signed-in user doesn't hold are greyed (the server refuses granting beyond your own rights). The box
// in a column's heading sets the whole column, greyed cells excepted.
// Delete is refused by the server while any user holds the role.
import { useState } from 'react';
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
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import type { Role, RolePage } from '../api/generated/backoffice';
import { describeError, isStale, problemText, STALE_MESSAGE } from '../api/errors';
import { useAfterSave } from '../lib/afterSave';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { useAuth } from '../auth/store';
import { useCanTenantWide } from '../auth/useCan';
import { GuardedForm } from '../lib/GuardedForm';
import { mayDiscard, useUnsaved } from '../lib/unsaved';
import type { Grid } from './permissions';
import { ACTIONS, holds, MODULES, toggle, toggleColumn, withinMine } from './permissions';
import { useLastRealPage } from '../lib/listParams';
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
        ...ACTIONS.map((action) => {
          const label = action.charAt(0).toUpperCase() + action.slice(1);
          const mayGrant = MODULES.filter((m) => holds(mine, m, action));
          const ticked = mayGrant.filter((m) => value[m]?.includes(action)).length;
          return {
            key: action,
            title: (
              <Checkbox
                aria-label={`${label} for every module`}
                checked={ticked > 0 && ticked === mayGrant.length}
                indeterminate={ticked > 0 && ticked < mayGrant.length}
                disabled={disabled || mayGrant.length === 0}
                onChange={(e) => onChange(toggleColumn(value, mayGrant, action, e.target.checked))}
              >
                {label}
              </Checkbox>
            ),
            render: (_: unknown, r: { module: string }) => (
              <Checkbox
                aria-label={`${r.module} ${action}`}
                checked={value[r.module]?.includes(action) ?? false}
                disabled={disabled || !holds(mine, r.module, action)}
                onChange={(e) => onChange(toggle(value, r.module, action, e.target.checked))}
              />
            ),
          };
        }),
      ]}
    />
  );
}

export function RolesPage() {
  const afterSave = useAfterSave();
  const { message } = AntApp.useApp();
  const mine = useAuth((s) => s.me?.permissions) as Record<string, string[]> | undefined;
  const canEdit = useCanTenantWide('Roles', 'edit');
  const canCreate = useCanTenantWide('Roles', 'create');
  const canDelete = useCanTenantWide('Roles', 'delete');
  const unsaved = useUnsaved();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['roles', 'list', page],
    queryFn: async () => (await api.listRoles({ page, pageSize: 25 })).data as RolePage,
  });
  useLastRealPage(list.data, setPage);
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
  const refresh = () => afterSave('roles');
  const isSystem = editing !== null && editing !== 'new' && editing.isSystem;
  // The server refuses any change to a role that can do more than you can.
  const stronger =
    editing !== null && editing !== 'new' && !isSystem && !withinMine(mine, editing.permissions);
  const readOnly = isSystem || stronger || !(editing === 'new' ? canCreate : canEdit);
  const close = () => {
    unsaved.clear();
    setEditing(null);
  };
  const askAndClose = () => {
    if (mayDiscard()) close();
  };

  const save = async () => {
    const v = await validated<{ name: string }>(form);
    if (!v) return;
    const { name } = v;
    setSaving(true);
    setProblem(null);
    try {
      const permissions = grid as api.UpdateRoleBody['permissions'];
      if (editing === 'new') await api.createRole({ name, permissions });
      else if (editing)
        await api.updateRole(editing.id, { name, permissions, rowVersion: editing.rowVersion });
      void message.success('Role saved');
      close();
      await refresh();
    } catch (err) {
      if (isStale(err)) setStale(true);
      else setProblem(placeFieldErrors(form, err, problemText));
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
        {canCreate && (
          <Button type="primary" onClick={() => open('new')}>
            New role
          </Button>
        )}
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
                  {r.isSystem || !canEdit || !withinMine(mine, r.permissions) ? 'View' : 'Edit'}
                </Button>
                {canDelete && !r.isSystem && withinMine(mine, r.permissions) && (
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
        title={editing === 'new' ? 'New role' : isSystem ? 'System role' : readOnly ? 'Role' : 'Edit role'}
        onClose={askAndClose}
        destroyOnHidden
        extra={
          !readOnly && (
            <Space>
              <Button onClick={askAndClose}>Cancel</Button>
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
                  close();
                  void refresh();
                }}
              >
                Reload
              </Button>
            }
          />
        )}
        {isSystem && (
          <Alert type="info" showIcon title="System roles are read-only." style={{ marginBottom: 12 }} />
        )}
        {stronger && (
          <Alert
            type="info"
            showIcon
            title="This role has permissions you don't hold, so you can't change it."
            style={{ marginBottom: 12 }}
          />
        )}
        {problem && <Alert type="error" showIcon title={problem} style={{ marginBottom: 12 }} />}
        <GuardedForm form={form} unsaved={unsaved} disabled={readOnly || saving}>
          <Form.Item
            name="name"
            label="Name"
            extra="lower_snake_case, e.g. regional_manager"
            rules={[{ required: true, message: 'Name is required' }]}
          >
            <Input />
          </Form.Item>
        </GuardedForm>
        <PermissionGrid
          value={grid}
          onChange={(g) => {
            unsaved.mark();
            setGrid(g);
          }}
          disabled={readOnly || saving}
          mine={mine}
        />
      </Drawer>
    </>
  );
}
