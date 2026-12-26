// Declarative form fields for master screens. Only presentation lives here: the server
// validates every value and its 400 details are mapped back onto these fields by name.
import { useEffect, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useUploadTracker } from '../lib/GuardedForm';
import { objectKey } from '../lib/objectKey';
import {
  Button,
  Col,
  ColorPicker,
  Form,
  Image,
  Input,
  InputNumber,
  Row,
  Select,
  Space,
  Switch,
  Upload,
} from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import { postApiAdminUploadsEntity } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { GstinSelect } from './GstinSelect';
import { PincodeInput } from './PincodeInput';
import { useAuth } from '../auth/store';

export interface Option {
  value: string | number;
  label: string;
}

/** Async option source for a reference field (another master). */
export interface RefSource {
  load: (q: string, filter: Record<string, unknown>) => Promise<Option[]>;
  /** another field whose value filters this one (e.g. cityId depends on stateId) */
  dependsOn?: { field: string; param: string };
  /** every row, inactive ones marked (labels for list cells and filters; A7.5) */
  all?: () => Promise<Option[]>;
  /** the named rows (at most 100) in one request, for the cells of a list too long for `all` */
  getMany?: (values: number[]) => Promise<Option[]>;
  /** one row, for a chosen value the loaded options don't have */
  get?: (value: string | number) => Promise<Option>;
}

export type UploadEntity = 'company-logo' | 'brand' | 'person' | 'movie-poster' | 'movie-still';

export interface FieldDef {
  name: string;
  label: string;
  kind:
    | 'text'
    | 'textarea'
    | 'number'
    | 'switch'
    | 'color'
    | 'date'
    | 'time'
    | 'select'
    | 'ref'
    /** several rows of a reference list (the value is an array) */
    | 'refs'
    /** a PIN code that fills the state and city of the same form (`fills`) */
    | 'pincode'
    /** one of the active GSTINs of the form's company in the form's state (companyId, stateId) */
    | 'gstin'
    | 'image';
  required?: boolean;
  options?: Option[];
  ref?: RefSource;
  entity?: UploadEntity;
  /** pincode only: the form's state field, and the name of its city field */
  fills?: { state: FieldDef; city: string };
  placeholder?: string;
  min?: number;
  max?: number;
  /** grid span out of 24 (default 12) */
  span?: number;
  help?: string;
  /** format check on the client (a message, or null when fine); the server still decides */
  validate?: (value: unknown) => string | null;
  /** select only: pick several values (the value is an array) */
  multiple?: boolean;
  /**
   * Locked while this switch of the same form is on: the server then fills the field itself, and
   * what was typed would be lost.
   */
  lockedWhile?: string;
  /**
   * F10: only staff with access to every cinema may change it (the server refuses others with
   * 403); shown read-only to the rest. Cosmetic, like useCan.
   */
  tenantWideOnly?: boolean;
  /**
   * F13: the server's default for a new record. A new form starts with it, and an untouched
   * switch is sent as it (not as false). Every switch states one, matching the server. A field that
   * can't be empty is `required` as well: the server would put its default in place of a cleared value.
   */
  defaultValue?: unknown;
}

/** Starting values of a new record: each field's `defaultValue`. */
export function newRecordValues(fields: FieldDef[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) if (f.defaultValue !== undefined) out[f.name] = f.defaultValue;
  return out;
}

export const TENANT_WIDE_ONLY_HELP = 'Only staff with access to every cinema can change this';

/** Whether this signed-in user may edit the field (no user known: offered, the server decides). */
export function useFieldEditable(field: FieldDef): boolean {
  const me = useAuth((s) => s.me);
  return !field.tenantWideOnly || me === null || me.tenantWide;
}

export interface FieldGroup {
  title?: string;
  fields: FieldDef[];
}

/** Server rows → form values (null → undefined so inputs show empty). */
export function toFormValues(row: Record<string, unknown>, fields: FieldDef[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f.name] = row[f.name] ?? undefined;
  return out;
}

/**
 * Form values → request body: empty strings and undefined become null (whole-record PUT); an
 * untouched switch is its `defaultValue` (F13: the server's default, e.g. "show online" on), else
 * false, never null.
 */
export function toBody(values: Record<string, unknown>, fields: FieldDef[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.name];
    out[f.name] = v === undefined || v === '' ? (f.kind === 'switch' ? (f.defaultValue ?? false) : null) : v;
  }
  return out;
}

/** `value`, updated only after it has stopped changing for `ms` (search-as-you-type). */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export const REF_SEARCH_DEBOUNCE_MS = 300;
const NO_FILTER: Record<string, unknown> = {};

/**
 * Options for a reference picker through the query cache (R23): typing is debounced, and N
 * pickers over the same list (e.g. a state on every GST row) share one request.
 */
function useRefOptions(source: RefSource, q: string, filter: Record<string, unknown>) {
  const search = useDebounced(q, REF_SEARCH_DEBOUNCE_MS);
  const res = useQuery({
    queryKey: ['ref-options', objectKey(source), search, filter],
    queryFn: () => source.load(search, filter),
    staleTime: 60_000,
    retry: false,
  });
  return { options: res.data ?? [], loading: res.isFetching, ready: !res.isPending, failed: res.isError };
}

/** Options for chosen values the loaded list doesn't have (inactive, or past the first page). */
function useMissingOptions(
  source: RefSource,
  values: (string | number)[],
  options: Option[],
  ready: boolean,
): Option[] {
  const missing = ready ? values.filter((v) => !options.some((o) => o.value === v)) : [];
  const found = useQueries({
    queries: missing.map((v) => ({
      queryKey: ['ref-label', objectKey(source), v],
      queryFn: () => source.get!(v),
      enabled: Boolean(source.get),
      staleTime: 60_000,
      retry: false,
    })),
  });
  return missing.map((value, i) => ({
    value,
    label: found[i]?.data?.label ?? (found[i]?.isFetching ? '…' : `#${value}`),
  }));
}

// Fields the user just picked, per form; read once by the fields that depend on them.
const userPicks = new WeakMap<object, Set<string>>();
function markUserPick(form: object, name: string) {
  const set = userPicks.get(form) ?? new Set<string>();
  set.add(name);
  userPicks.set(form, set);
}
function consumeUserPick(form: object, name: string): boolean {
  return userPicks.get(form)?.delete(name) ?? false;
}

function RefSelect({
  field,
  value,
  onChange,
  id,
  readOnly,
}: {
  field: FieldDef;
  value?: number | null;
  onChange?: (v: number | null) => void;
  /** from Form.Item, so the label points at the control */
  id?: string;
  readOnly?: boolean;
}) {
  const form = Form.useFormInstance();
  const dep = field.ref?.dependsOn;
  const depValue = Form.useWatch(dep?.field ?? '__none__', form) as unknown;
  const [q, setQ] = useState('');
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // The user picked another parent (e.g. another state): the chosen child no longer fits, clear
  // it (A89). Only a user pick counts: a record (re)loading sets both values together, and
  // setFieldsValue can't be told apart from typing by the form itself.
  useEffect(() => {
    if (!dep || !consumeUserPick(form, dep.field)) return;
    onChangeRef.current?.(null);
  }, [dep, depValue, form]);

  const filter = dep && depValue != null ? { [dep.param]: depValue } : {};
  const { options, loading, ready, failed } = useRefOptions(field.ref!, q, filter);
  // While searching, the list shows matches only; the Select itself remembers the chosen label.
  const chosen = useMissingOptions(field.ref!, value == null ? [] : [value], options, ready && q === '');

  return (
    <Select
      id={id}
      allowClear
      showSearch={{ filterOption: false, onSearch: setQ }}
      loading={loading}
      options={[...options, ...chosen]}
      value={value ?? undefined}
      onChange={(v) => {
        // The search is over: a value set later must find its name again.
        setQ('');
        markUserPick(form, field.name);
        onChange?.((v as number | undefined) ?? null);
      }}
      placeholder={field.placeholder ?? 'Select'}
      status={failed ? 'error' : undefined}
      notFoundContent={failed ? 'Could not load the list. Type to retry.' : undefined}
      // undefined, not false: an explicit false would override a disabled form
      disabled={readOnly || (dep && depValue == null) ? true : undefined}
    />
  );
}

/**
 * Multi-select over a reference list that searches the server (A7.5): the first page is shown,
 * typing searches the rest. Labels of every option seen are kept, so chosen values stay named
 * after a search moves on.
 */
export function RefMultiSelect<V extends string | number>({
  source,
  value,
  onChange,
  disabled,
  ariaLabel,
  id,
}: {
  source: RefSource;
  value: V[];
  onChange: (v: V[]) => void;
  disabled?: boolean;
  ariaLabel: string;
  /** from Form.Item, so the label and server errors find the control */
  id?: string;
}) {
  const [q, setQ] = useState('');
  const { options, loading, ready, failed } = useRefOptions(source, q, NO_FILTER);
  const seen = useRef(new Map<unknown, Option>());
  for (const x of options) seen.current.set(x.value, x);
  const known = [...seen.current.values()];
  const named = useMissingOptions(source, value, known, ready);

  // Chosen values the current search didn't return still need an option to show their label.
  const shown = [
    ...options,
    ...value
      .filter((v) => !options.some((o) => o.value === v))
      .map(
        (v) =>
          seen.current.get(v) ?? named.find((o) => o.value === v) ?? { value: v, label: `#${String(v)}` },
      ),
  ];
  return (
    <Select
      id={id}
      mode="multiple"
      aria-label={ariaLabel}
      style={{ width: '100%' }}
      disabled={disabled}
      value={value}
      onChange={(v) => onChange(v as V[])}
      options={shown}
      showSearch={{ filterOption: false, onSearch: setQ }}
      loading={loading}
      status={failed ? 'error' : undefined}
      notFoundContent={failed ? 'Could not load the list. Type to retry.' : undefined}
    />
  );
}

/** One value of a long list, searched on the server (list filters; RefSelect is the form field). */
export function RefSearchSelect({
  source,
  value,
  onChange,
  label,
}: {
  source: RefSource;
  value: number | null;
  onChange: (v: number | null) => void;
  label: string;
}) {
  const [q, setQ] = useState('');
  const { options, loading, ready, failed } = useRefOptions(source, q, NO_FILTER);
  const chosen = useMissingOptions(source, value === null ? [] : [value], options, ready && q === '');
  return (
    <Select
      allowClear
      aria-label={label}
      style={{ minWidth: 180 }}
      placeholder={label}
      showSearch={{ filterOption: false, onSearch: setQ }}
      loading={loading}
      options={[...options, ...chosen]}
      value={value ?? undefined}
      onChange={(v) => {
        setQ('');
        onChange((v as number | undefined) ?? null);
      }}
      status={failed ? 'error' : undefined}
    />
  );
}

function PincodeField({
  field,
  ...rest
}: {
  field: FieldDef;
  id?: string;
  value?: string;
  disabled?: boolean;
}) {
  const { state, city } = field.fills!;
  return (
    <PincodeInput {...rest} stateField={state.name} cityField={city} fillState={useFieldEditable(state)} />
  );
}

function RefsField({
  field,
  value,
  onChange,
  disabled,
  id,
}: {
  field: FieldDef;
  id?: string;
  value?: (string | number)[];
  onChange?: (v: (string | number)[]) => void;
  disabled?: boolean;
}) {
  return (
    <RefMultiSelect
      id={id}
      source={field.ref!}
      ariaLabel={field.label}
      value={value ?? []}
      onChange={(v) => onChange?.(v)}
      disabled={disabled}
    />
  );
}

export function ImageField({
  entity,
  value,
  onChange,
}: {
  entity: UploadEntity;
  value?: string | null;
  onChange?: (v: string | null) => void;
}) {
  // Both belong to one value: after a reload, or on another record, they are gone.
  const path = value ?? null;
  const [failed, setFailed] = useState<{ path: string | null; text: string } | null>(null);
  const [uploaded, setUploaded] = useState<{ path: string | null; url: string | null } | null>(null);
  const error = failed?.path === path ? failed.text : null;
  const preview = path && uploaded?.path === path ? uploaded.url : null;
  const track = useUploadTracker();
  return (
    <Space orientation="vertical">
      {preview && <Image src={preview} width={96} />}
      {value && !preview && <span>{value.split('/').pop()}</span>}
      <Space>
        <Upload
          accept="image/png,image/jpeg,image/webp"
          showUploadList={false}
          customRequest={({ file, onSuccess, onError }) => {
            setFailed(null);
            const upload = postApiAdminUploadsEntity(entity, { file: file as Blob })
              .then((res) => {
                const body = res.data as { paths: { md?: string }; urls: { md?: string } };
                onChange?.(body.paths.md ?? null);
                setUploaded({ path: body.paths.md ?? null, url: body.urls.md ?? null });
                onSuccess?.(body);
              })
              .catch((e: unknown) => {
                setFailed({ path, text: describeError(e) });
                onError?.(e as Error);
              });
            track(upload);
          }}
        >
          <Button icon={<UploadOutlined />}>Upload</Button>
        </Upload>
        {value && <Button onClick={() => onChange?.(null)}>Remove</Button>}
      </Space>
      {error && <span role="alert">{error}</span>}
    </Space>
  );
}

function control(field: FieldDef, readOnly: boolean) {
  // undefined, not false: an explicit false would override a disabled form
  const disabled = readOnly || undefined;
  switch (field.kind) {
    case 'textarea':
      return <Input.TextArea rows={3} placeholder={field.placeholder} disabled={disabled} />;
    case 'number':
      return <InputNumber style={{ width: '100%' }} min={field.min} max={field.max} disabled={disabled} />;
    case 'switch':
      return <Switch disabled={disabled} />;
    case 'color':
      return (
        <ColorPicker format="hex" disabledAlpha showText allowClear={!field.required} disabled={disabled} />
      );
    case 'date':
      return <Input type="date" disabled={disabled} />;
    case 'time':
      return <Input type="time" disabled={disabled} />;
    case 'select':
      return (
        <Select
          allowClear={!field.required}
          mode={field.multiple ? 'multiple' : undefined}
          options={field.options}
          placeholder={field.placeholder ?? 'Select'}
          disabled={disabled}
        />
      );
    case 'ref':
      return <RefSelect field={field} readOnly={readOnly} />;
    case 'refs':
      return <RefsField field={field} disabled={disabled} />;
    case 'pincode':
      return <PincodeField field={field} disabled={disabled} />;
    case 'gstin':
      return <GstinSelect disabled={disabled} />;
    case 'image':
      return <ImageField entity={field.entity!} />;
    default:
      return <Input placeholder={field.placeholder} disabled={disabled} />;
  }
}

/** One labelled Form.Item for a field; `name` may be a path inside a Form.List. */
export function FieldItem({ field: f, name }: { field: FieldDef; name?: (string | number)[] }) {
  const readOnly = !useFieldEditable(f);
  const locked = Form.useWatch(f.lockedWhile ?? '__none__', Form.useFormInstance()) === true;
  return (
    <Form.Item
      name={name ?? f.name}
      label={f.label}
      // extra, not help: antd shows `help` instead of the field's errors (N1)
      extra={readOnly ? TENANT_WIDE_ONLY_HELP : f.help}
      valuePropName={f.kind === 'switch' ? 'checked' : 'value'}
      getValueFromEvent={
        f.kind === 'color'
          ? (c: { cleared: unknown; toHexString: () => string }) =>
              c.cleared ? null : c.toHexString().toUpperCase()
          : undefined
      }
      rules={[
        ...(f.required ? [{ required: true, message: `${f.label} is required` }] : []),
        ...(f.validate
          ? [
              {
                validator: (_: unknown, v: unknown) => {
                  const problem = v === undefined || v === null || v === '' ? null : f.validate!(v);
                  return problem ? Promise.reject(new Error(problem)) : Promise.resolve();
                },
              },
            ]
          : []),
      ]}
    >
      {control(f, readOnly || locked)}
    </Form.Item>
  );
}

/** Renders groups of fields in a two-column grid inside an existing <Form>. */
export function FieldsGrid({ groups }: { groups: FieldGroup[] }) {
  return (
    <>
      {groups.map((g, i) => (
        <div key={g.title ?? i}>
          {g.title && <h4 style={{ margin: '8px 0 12px' }}>{g.title}</h4>}
          <Row gutter={16}>
            {g.fields.map((f) => (
              <Col key={f.name} span={f.span ?? 12}>
                <FieldItem field={f} />
              </Col>
            ))}
          </Row>
        </div>
      ))}
    </>
  );
}
