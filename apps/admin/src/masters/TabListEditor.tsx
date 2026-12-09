// Editable list for a sub-resource tab (company GST / contacts / documents). The tab loads its
// rows, edits them locally, and saves the whole list in one PUT with the record's rowVersion.
// Server 400 details such as body.items.2.gstin land on that row's field.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, App as AntApp, Button, Col, Form, Row as GridRow, Space } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { placeFieldErrors } from './useRecord';
import type { FieldDef } from './fields';
import { FieldItem } from './fields';
import { validated } from '../lib/forms';

export interface TabData<T> {
  items: T[];
  rowVersion: string;
}

export interface TabListEditorProps<T> {
  load: () => Promise<TabData<T>>;
  save: (body: { rowVersion: string; items: T[] }) => Promise<TabData<T>>;
  /** the parent record's current rowVersion (shared with the main form and other tabs) */
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
  fields: FieldDef[];
  newItem: () => Partial<T>;
  max: number;
  addLabel: string;
  /** extra controls per row (e.g. upload/download), given the row's index in the list */
  rowExtra?: (index: number, form: FormInstance) => ReactNode;
  /** turn form items into the request items (drop ids, nulls for blanks) */
  toItems?: (items: Record<string, unknown>[]) => T[];
}

export const blankToNull = (
  items: Record<string, unknown>[],
  fields: FieldDef[],
): Record<string, unknown>[] =>
  items.map((i) =>
    Object.fromEntries(
      fields.map((f) => {
        const v = i[f.name];
        return [f.name, v === undefined || v === '' ? (f.kind === 'switch' ? false : null) : v];
      }),
    ),
  );

export function TabListEditor<T>(p: TabListEditorProps<T>) {
  const [form] = Form.useForm();
  const { message } = AntApp.useApp();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const { load } = p;
  // Parents pass inline callbacks: a ref keeps reload stable (no reload loop on every render).
  const onSaved = useRef(p.onSaved);
  onSaved.current = p.onSaved;

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const data = await load();
      form.setFieldsValue({ items: data.items });
      // The parent's rowVersion must follow what was loaded (after a STALE_WRITE it is behind).
      onSaved.current(data.rowVersion);
      setStale(false);
    } catch (err) {
      void message.error(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [load, form, message]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const submit = async () => {
    const values = await validated<{ items?: Record<string, unknown>[] }>(form);
    if (!values) return;
    const raw = values.items ?? [];
    const items = p.toItems ? p.toItems(raw) : (blankToNull(raw, p.fields) as T[]);
    setSaving(true);
    try {
      const data = await p.save({ rowVersion: p.rowVersion, items });
      form.setFieldsValue({ items: data.items });
      p.onSaved(data.rowVersion);
      void message.success('Saved');
    } catch (err) {
      if (isStale(err)) setStale(true);
      else if (!placeFieldErrors(form, err)) void message.error(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Form form={form} layout="vertical" disabled={loading}>
      {stale && (
        <Alert
          type="warning"
          showIcon
          message={STALE_MESSAGE}
          action={<Button onClick={() => void reload()}>Reload</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      <Form.List name="items">
        {(rows, { add, remove }) => (
          <>
            {rows.map((r) => (
              <GridRow
                key={r.key}
                gutter={12}
                align="bottom"
                style={{ borderBottom: '1px solid #f0f0f0', marginBottom: 12 }}
              >
                {p.fields.map((f) => (
                  <Col key={f.name} span={f.span ?? 4}>
                    <FieldItem field={f} name={[r.name, f.name]} />
                  </Col>
                ))}
                <Col flex="none">
                  <Form.Item label=" ">
                    <Space>
                      {p.rowExtra?.(r.name, form)}
                      <Button
                        aria-label="Remove row"
                        icon={<DeleteOutlined />}
                        onClick={() => remove(r.name)}
                      />
                    </Space>
                  </Form.Item>
                </Col>
              </GridRow>
            ))}
            <Space>
              <Button
                icon={<PlusOutlined />}
                disabled={rows.length >= p.max}
                onClick={() => add(p.newItem())}
              >
                {p.addLabel}
              </Button>
              <Button type="primary" loading={saving} onClick={() => void submit()}>
                Save
              </Button>
            </Space>
          </>
        )}
      </Form.List>
    </Form>
  );
}
