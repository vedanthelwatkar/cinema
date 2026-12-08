// Declarative form fields for master screens. Only presentation lives here: the server
// validates every value and its 400 details are mapped back onto these fields by name.
import { useEffect, useState } from 'react';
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

export interface Option {
  value: string | number;
  label: string;
}

/** Async option source for a reference field (another master). */
export interface RefSource {
  load: (q: string, filter: Record<string, unknown>) => Promise<Option[]>;
  /** another field whose value filters this one (e.g. cityId depends on stateId) */
  dependsOn?: { field: string; param: string };
}

export type UploadEntity = 'company-logo' | 'brand' | 'person' | 'movie-poster' | 'movie-still';

export interface FieldDef {
  name: string;
  label: string;
  kind: 'text' | 'textarea' | 'number' | 'switch' | 'color' | 'date' | 'time' | 'select' | 'ref' | 'image';
  required?: boolean;
  options?: Option[];
  ref?: RefSource;
  entity?: UploadEntity;
  placeholder?: string;
  min?: number;
  max?: number;
  /** grid span out of 24 (default 12) */
  span?: number;
  help?: string;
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
 * untouched switch is false, not null.
 */
export function toBody(values: Record<string, unknown>, fields: FieldDef[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.name];
    out[f.name] = v === undefined || v === '' ? (f.kind === 'switch' ? false : null) : v;
  }
  return out;
}

function RefSelect({
  field,
  value,
  onChange,
}: {
  field: FieldDef;
  value?: number | null;
  onChange?: (v: number | null) => void;
}) {
  const form = Form.useFormInstance();
  const dep = field.ref?.dependsOn;
  const depValue = Form.useWatch(dep?.field ?? '__none__', form) as unknown;
  const [options, setOptions] = useState<Option[]>([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let live = true;
    const filter = dep && depValue != null ? { [dep.param]: depValue } : {};
    setLoading(true);
    field
      .ref!.load(q, filter)
      .then((o) => live && setOptions(o))
      .catch(() => live && setOptions([]))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [field, dep, depValue, q]);

  return (
    <Select
      allowClear
      showSearch={{ filterOption: false, onSearch: setQ }}
      loading={loading}
      options={options}
      value={value ?? undefined}
      onChange={(v) => onChange?.((v as number | undefined) ?? null)}
      placeholder={field.placeholder ?? 'Select'}
      disabled={Boolean(dep && depValue == null)}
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
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  return (
    <Space direction="vertical">
      {preview && <Image src={preview} width={96} />}
      {value && !preview && <span>{value.split('/').pop()}</span>}
      <Space>
        <Upload
          accept="image/png,image/jpeg,image/webp"
          showUploadList={false}
          customRequest={({ file, onSuccess, onError }) => {
            setError(null);
            postApiAdminUploadsEntity(entity, { file: file as Blob })
              .then((res) => {
                const body = res.data as { paths: { md?: string }; urls: { md?: string } };
                onChange?.(body.paths.md ?? null);
                setPreview(body.urls.md ?? null);
                onSuccess?.(body);
              })
              .catch((e: unknown) => {
                setError(describeError(e));
                onError?.(e as Error);
              });
          }}
        >
          <Button icon={<UploadOutlined />}>Upload</Button>
        </Upload>
        {value && (
          <Button
            onClick={() => {
              onChange?.(null);
              setPreview(null);
            }}
          >
            Remove
          </Button>
        )}
      </Space>
      {error && <span role="alert">{error}</span>}
    </Space>
  );
}

function control(field: FieldDef) {
  switch (field.kind) {
    case 'textarea':
      return <Input.TextArea rows={3} placeholder={field.placeholder} />;
    case 'number':
      return <InputNumber style={{ width: '100%' }} min={field.min} max={field.max} />;
    case 'switch':
      return <Switch />;
    case 'color':
      return <ColorPicker format="hex" disabledAlpha showText />;
    case 'date':
      return <Input type="date" />;
    case 'time':
      return <Input type="time" />;
    case 'select':
      return <Select allowClear options={field.options} placeholder={field.placeholder ?? 'Select'} />;
    case 'ref':
      return <RefSelect field={field} />;
    case 'image':
      return <ImageField entity={field.entity!} />;
    default:
      return <Input placeholder={field.placeholder} />;
  }
}

/** One labelled Form.Item for a field; `name` may be a path inside a Form.List. */
export function FieldItem({ field: f, name }: { field: FieldDef; name?: (string | number)[] }) {
  return (
    <Form.Item
      name={name ?? f.name}
      label={f.label}
      help={f.help}
      valuePropName={f.kind === 'switch' ? 'checked' : 'value'}
      getValueFromEvent={
        f.kind === 'color' ? (c: { toHexString: () => string }) => c.toHexString().toUpperCase() : undefined
      }
      rules={f.required ? [{ required: true, message: `${f.label} is required` }] : undefined}
    >
      {control(f)}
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
