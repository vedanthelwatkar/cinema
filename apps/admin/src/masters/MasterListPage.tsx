// Generic master list + create/edit drawer. Filters, search, page and sort live in the URL so a
// view can be bookmarked or shared. Edits send the record's rowVersion; a 409 STALE_WRITE keeps
// the user's input and offers a reload. Server 400 details land on the matching fields.
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Drawer,
  Form,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { TableProps } from 'antd';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useCanCreateResource, useCanEditResource } from './useCanEditResource';
import { GuardedForm } from '../lib/GuardedForm';
import { pageParams, positiveInt, useListParams } from '../lib/listParams';
import { mayDiscard, useUnsaved } from '../lib/unsaved';
import { FieldsGrid, RefSearchSelect, newRecordValues, toBody, toFormValues } from './fields';
import type { FieldDef, RefSource } from './fields';
import { useAllOptions, useRefLabel, useRowLabels } from './refLabels';
import { allFields } from './resources';
import type { MasterResource, Row } from './resources';
import { SearchBox } from './SearchBox';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { validated } from '../lib/forms';

/** URL search params → list query (only known keys pass through). */
export function listParams(sp: URLSearchParams, filters: FieldDef[]): Record<string, unknown> {
  const p: Record<string, unknown> = {
    ...pageParams(sp),
  };
  const q = sp.get('q');
  if (q) p.q = q;
  const sort = sp.get('sort');
  if (sort) p.sort = sort;
  const active = sp.get('isActive');
  if (active === 'true' || active === 'false') p.isActive = active === 'true';
  for (const f of filters) {
    const v = sp.get(f.name);
    if (v === null || v === '') continue;
    if (f.kind !== 'ref') p[f.name] = v;
    else if (positiveInt(v) !== null) p[f.name] = positiveInt(v);
  }
  return p;
}

/** A source too long to load whole (no `all`): only the values shown are read. */
function LongRefCell({ source, value }: { source: RefSource; value: unknown }) {
  const ids = ([] as unknown[]).concat(value ?? []) as (string | number)[];
  return <>{useRowLabels(source, ids).join(', ')}</>;
}

function RefCell({ source, value }: { source: RefSource; value: unknown }) {
  const label = useRefLabel(source);
  return <>{Array.isArray(value) ? value.map(label).join(', ') : label(value)}</>;
}

function FilterSelect({
  field,
  value,
  onChange,
}: {
  field: FieldDef;
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const { data } = useAllOptions(field.ref);
  if (field.ref && !field.ref.all)
    return (
      <RefSearchSelect
        source={field.ref}
        value={value === null ? null : positiveInt(value)}
        onChange={(v) => onChange(v === null ? null : String(v))}
        label={field.label}
      />
    );
  return (
    <Select
      allowClear
      style={{ minWidth: 180 }}
      placeholder={field.label}
      options={field.options ?? data ?? []}
      value={value === null ? undefined : field.kind === 'ref' ? Number(value) : value}
      onChange={(v) => onChange(v === undefined || v === null ? null : String(v))}
      aria-label={field.label}
    />
  );
}

export function MasterListPage({ resource }: { resource: MasterResource }) {
  const { sp, setParam, pagination } = useListParams();
  const canEdit = useCanEditResource(resource);
  const canCreate = useCanCreateResource(resource);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { message } = AntApp.useApp();
  const params = listParams(sp, resource.filters);
  const queryKey = [resource.key, 'list', params];
  const list = useQuery({
    queryKey,
    queryFn: () => resource.api.list(params),
  });

  const [editing, setEditing] = useState<Row | 'new' | null>(null);
  // The open form saves with the create right for a new record, the edit right for an existing one.
  const canSave = editing === 'new' ? canCreate : canEdit;
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [form] = Form.useForm();
  const unsaved = useUnsaved();
  const fields = allFields(resource.groups);

  const refresh = () => qc.invalidateQueries({ queryKey: [resource.key] });

  const open = async (row: Row | 'new') => {
    if (resource.detailPath) {
      void navigate(resource.detailPath(row === 'new' ? 'new' : row.id));
      return;
    }
    setStale(false);
    form.resetFields();
    form.setFieldsValue(row === 'new' ? newRecordValues(fields) : toFormValues(row, fields));
    setEditing(row);
  };

  const close = () => {
    unsaved.clear();
    setEditing(null);
  };
  const askAndClose = () => {
    if (mayDiscard()) close();
  };

  const reload = async () => {
    if (!editing || editing === 'new') return;
    try {
      const fresh = await resource.api.get(editing.id);
      form.setFieldsValue(toFormValues(fresh, fields));
      unsaved.clear();
      setEditing(fresh);
      setStale(false);
    } catch (err) {
      void message.error(describeError(err));
    }
  };

  const save = async () => {
    const values = await validated(form);
    if (!values) return;
    const body = toBody(values, fields);
    setSaving(true);
    try {
      if (editing === 'new') await resource.api.create(body);
      else if (editing) await resource.api.update(editing.id, { ...body, rowVersion: editing.rowVersion });
      void message.success(`${resource.noun} saved`);
      close();
      await refresh();
    } catch (err) {
      if (isStale(err)) setStale(true);
      else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (row: Row, active: boolean) => {
    try {
      const call = active ? resource.api.activate : resource.api.deactivate;
      await call(row.id, { rowVersion: row.rowVersion });
      await refresh();
    } catch (err) {
      void message.error(isStale(err) ? STALE_MESSAGE : describeError(err));
      await refresh();
    }
  };

  const columns: TableProps<Row>['columns'] = [
    ...resource.columns.map((c) => ({
      key: c.key,
      dataIndex: c.key,
      title: c.title,
      render: (v: unknown) => {
        if (c.ref)
          return c.ref.all ? <RefCell source={c.ref} value={v} /> : <LongRefCell source={c.ref} value={v} />;
        if (c.color && typeof v === 'string') return <Tag color={v}>{v}</Tag>;
        if (c.bool) return v ? <Tag>Yes</Tag> : null;
        return v == null ? '' : String(v);
      },
    })),
    {
      key: 'isActive',
      title: 'Active',
      render: (_: unknown, row: Row) => (
        <Switch
          size="small"
          checked={row.isActive}
          disabled={!canEdit || resource.isSystemRow?.(row)}
          aria-label={`Active ${String(row.name ?? row.id)}`}
          onChange={(v) => void toggle(row, v)}
        />
      ),
    },
    {
      key: 'actions',
      title: '',
      render: (_: unknown, row: Row) => (
        <Button type="link" onClick={() => void open(row)}>
          {resource.detailPath ? 'Open' : canEdit ? 'Edit' : 'View'}
        </Button>
      ),
    },
  ];

  const data = list.data;
  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 16 }} wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>
          {resource.title}
        </Typography.Title>
        {canCreate && (
          <Button type="primary" onClick={() => void open('new')}>
            New {resource.noun.toLowerCase()}
          </Button>
        )}
      </Space>
      <Space wrap style={{ marginBottom: 16 }}>
        <SearchBox q={sp.get('q')} onSearch={(v) => setParam('q', v)} />
        <Select
          style={{ width: 140 }}
          value={sp.get('isActive') ?? 'all'}
          onChange={(v) => setParam('isActive', v === 'all' ? null : v)}
          options={[
            { value: 'all', label: 'All' },
            { value: 'true', label: 'Active' },
            { value: 'false', label: 'Inactive' },
          ]}
          aria-label="Status"
        />
        {resource.filters.map((f) => (
          <FilterSelect key={f.name} field={f} value={sp.get(f.name)} onChange={(v) => setParam(f.name, v)} />
        ))}
      </Space>
      {list.error && (
        <Alert type="error" showIcon title={describeError(list.error)} style={{ marginBottom: 16 }} />
      )}
      <Table<Row>
        rowKey="id"
        loading={list.isLoading}
        columns={columns}
        dataSource={data?.items ?? []}
        pagination={pagination(data)}
      />
      <Drawer
        open={editing !== null}
        size="large"
        title={`${editing === 'new' ? 'New' : canEdit ? 'Edit' : 'View'} ${resource.noun.toLowerCase()}`}
        onClose={askAndClose}
        destroyOnHidden
        extra={
          <Space>
            <Button onClick={askAndClose}>{canSave ? 'Cancel' : 'Close'}</Button>
            {canSave && (
              <Button type="primary" loading={saving} disabled={uploading} onClick={() => void save()}>
                Save
              </Button>
            )}
          </Space>
        }
      >
        {stale && (
          <Alert
            type="warning"
            showIcon
            title={STALE_MESSAGE}
            action={<Button onClick={() => void reload()}>Reload</Button>}
            style={{ marginBottom: 16 }}
          />
        )}
        {editing !== null && editing !== 'new' && resource.isSystemRow?.(editing) && (
          <Alert type="info" showIcon title={resource.systemRowNote} style={{ marginBottom: 16 }} />
        )}
        <GuardedForm form={form} unsaved={unsaved} disabled={saving || !canSave} onUploading={setUploading}>
          <FieldsGrid groups={resource.groups} />
        </GuardedForm>
        {editing !== null &&
          editing !== 'new' &&
          resource.drawerExtra?.(editing, {
            canEdit,
            // merged, never replaced (N7): the answer may hold only the changed fields
            onChanged: (changed) => {
              setEditing((cur) => (cur && cur !== 'new' ? { ...cur, ...changed } : cur));
              void refresh();
            },
          })}
      </Drawer>
    </>
  );
}
