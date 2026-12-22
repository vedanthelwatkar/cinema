// Generic master list + create/edit drawer. Filters, search, page and sort live in the URL so a
// view can be bookmarked or shared. Edits send the record's rowVersion; a 409 STALE_WRITE keeps
// the user's input and offers a reload. Server 400 details land on the matching fields.
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Drawer,
  Form,
  Input,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { TableProps } from 'antd';
import { describeError, duplicateField, isStale, serverFieldErrors, STALE_MESSAGE } from '../api/errors';
import { FieldsGrid, toBody, toFormValues } from './fields';
import type { FieldDef, Option } from './fields';
import { allFields, objectKey } from './resources';
import type { Column, MasterResource, Row } from './resources';
import { validated } from '../lib/forms';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

/** URL search params → list query (only known keys pass through). */
/** A positive whole number from the URL, or null (a hand-edited "abc" or "1.5" is ignored; A90). */
const positiveInt = (v: string | null): number | null => {
  const n = Number(v);
  return v !== null && Number.isInteger(n) && n > 0 ? n : null;
};

export function listParams(sp: URLSearchParams, filters: FieldDef[]): Record<string, unknown> {
  const p: Record<string, unknown> = {
    page: positiveInt(sp.get('page')) ?? 1,
    pageSize: Math.min(positiveInt(sp.get('pageSize')) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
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

function useRefLabels(column: Column): Map<unknown, string> {
  const { data } = useQuery({
    // keyed by the source, not the column name: two lists may share a column name (R23)
    queryKey: ['ref-labels', column.ref ? objectKey(column.ref) : column.key],
    queryFn: () => (column.ref!.all ? column.ref!.all() : column.ref!.load('', {})),
    enabled: Boolean(column.ref),
    staleTime: 60_000,
  });
  return labelMap(data);
}

// One label map per loaded list, shared by every cell of the column (R23).
const labelMaps = new WeakMap<Option[], Map<unknown, string>>();
const EMPTY_LABELS = new Map<unknown, string>();
export function labelMap(data: Option[] | undefined): Map<unknown, string> {
  if (!data) return EMPTY_LABELS;
  let m = labelMaps.get(data);
  if (!m) {
    m = new Map(data.map((o) => [o.value, o.label]));
    labelMaps.set(data, m);
  }
  return m;
}

function RefCell({ column, value }: { column: Column; value: unknown }) {
  const labels = useRefLabels(column);
  return <>{value == null ? '' : (labels.get(value) ?? `#${String(value)}`)}</>;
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
  const { data } = useQuery({
    // one cache entry per source: the same field name on two lists must not share options (R23)
    queryKey: [
      'filter-options',
      field.ref ? objectKey(field.ref) : field.options ? objectKey(field.options) : field.name,
    ],
    queryFn: () =>
      field.ref
        ? field.ref.all
          ? field.ref.all()
          : field.ref.load('', {})
        : Promise.resolve(field.options ?? []),
    staleTime: 60_000,
  });
  return (
    <Select
      allowClear
      style={{ minWidth: 180 }}
      placeholder={field.label}
      options={data ?? []}
      value={value === null ? undefined : field.kind === 'ref' ? Number(value) : value}
      onChange={(v) => onChange(v === undefined || v === null ? null : String(v))}
      aria-label={field.label}
    />
  );
}

export function MasterListPage({ resource }: { resource: MasterResource }) {
  const [sp, setSp] = useSearchParams();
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
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const fields = allFields(resource.groups);

  const setParam = (k: string, v: string | null) => {
    const next = new URLSearchParams(sp);
    if (v === null || v === '') next.delete(k);
    else next.set(k, v);
    if (k !== 'page') next.delete('page');
    setSp(next);
  };

  const refresh = () => qc.invalidateQueries({ queryKey: [resource.key] });

  const open = async (row: Row | 'new') => {
    if (resource.detailPath) {
      void navigate(resource.detailPath(row === 'new' ? 'new' : row.id));
      return;
    }
    setStale(false);
    form.resetFields();
    if (row !== 'new') form.setFieldsValue(toFormValues(row, fields));
    setEditing(row);
  };

  const reload = async () => {
    if (!editing || editing === 'new') return;
    try {
      const fresh = await resource.api.get(editing.id);
      form.setFieldsValue(toFormValues(fresh, fields));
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
      setEditing(null);
      await refresh();
    } catch (err) {
      if (isStale(err)) setStale(true);
      const fieldErrors = serverFieldErrors(err);
      const dup = duplicateField(err);
      if (dup) fieldErrors.push({ name: [dup], errors: [`This ${dup} is already in use`] });
      if (fieldErrors.length) form.setFields(fieldErrors);
      else if (!isStale(err)) void message.error(describeError(err));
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
        if (c.ref) return <RefCell column={c} value={v} />;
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
          disabled={resource.isSystemRow?.(row)}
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
          {resource.detailPath ? 'Open' : 'Edit'}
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
        <Button type="primary" onClick={() => void open('new')}>
          New {resource.noun.toLowerCase()}
        </Button>
      </Space>
      <Space wrap style={{ marginBottom: 16 }}>
        <Input.Search
          allowClear
          placeholder="Search"
          // re-mounted when the URL's q changes (Back/Forward), so the box shows the search in use
          key={sp.get('q') ?? ''}
          defaultValue={sp.get('q') ?? ''}
          onSearch={(v) => setParam('q', v)}
          style={{ width: 240 }}
          aria-label="Search"
        />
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
        pagination={{
          current: data?.page ?? 1,
          pageSize: data?.pageSize ?? DEFAULT_PAGE_SIZE,
          total: data?.total ?? 0,
          showSizeChanger: true,
          pageSizeOptions: [25, 50, 100],
          onChange: (page, pageSize) => {
            const next = new URLSearchParams(sp);
            next.set('page', String(page));
            next.set('pageSize', String(pageSize));
            setSp(next);
          },
        }}
      />
      <Drawer
        open={editing !== null}
        size="large"
        title={
          editing === 'new' ? `New ${resource.noun.toLowerCase()}` : `Edit ${resource.noun.toLowerCase()}`
        }
        onClose={() => setEditing(null)}
        destroyOnHidden
        extra={
          <Space>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button type="primary" loading={saving} onClick={() => void save()}>
              Save
            </Button>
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
          <Alert
            type="info"
            showIcon
            title="System row: only the description can change."
            style={{ marginBottom: 16 }}
          />
        )}
        <Form form={form} layout="vertical">
          <FieldsGrid groups={resource.groups} />
        </Form>
        {editing !== null &&
          editing !== 'new' &&
          resource.drawerExtra?.(editing, () => {
            void reload();
            void refresh();
          })}
      </Drawer>
    </>
  );
}
