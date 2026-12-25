// Editable list for a sub-resource tab (company GST / contacts / documents). The tab loads its
// rows, edits them locally, and saves the whole list in one PUT with the record's rowVersion.
// Server 400 details such as body.items.2.gstin land on that row's field.
import { useCallback } from 'react';
import type { ReactNode } from 'react';
import { Button, Col, Form, Row as GridRow, Space } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import { GuardedForm } from '../lib/GuardedForm';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import type { FieldDef } from './fields';
import { FieldItem, toBody } from './fields';
import { validated } from '../lib/forms';
import { useVersionedTab } from './useVersionedTab';
import type { RecordLink } from './useVersionedTab';

export interface TabData<T> {
  items: T[];
  rowVersion: string;
}

export interface TabListEditorProps<T> {
  load: () => Promise<TabData<T>>;
  /** null: the user cancelled, nothing was saved */
  save: (body: { rowVersion: string; items: T[] }) => Promise<TabData<T> | null>;
  /** the record page this tab belongs to */
  record: RecordLink;
  fields: FieldDef[];
  newItem: () => Partial<T>;
  max: number;
  addLabel: string;
  /** extra controls per row (e.g. upload/download), given the row's index in the list */
  rowExtra?: (index: number, form: FormInstance) => ReactNode;
  /** turn form items into the request items (drop ids, nulls for blanks) */
  toItems?: (items: Record<string, unknown>[]) => T[];
}

export function TabListEditor<T>(p: TabListEditorProps<T>) {
  const [form] = Form.useForm();
  const { save, saving, unsaved, notice, locked } = useVersionedTab(
    p.record,
    p.load,
    useCallback((data: TabData<T>) => form.setFieldsValue({ items: data.items }), [form]),
  );

  const submit = async () => {
    const values = await validated<{ items?: Record<string, unknown>[] }>(form);
    if (!values) return;
    const raw = values.items ?? [];
    const items = p.toItems ? p.toItems(raw) : (raw.map((i) => toBody(i, p.fields)) as T[]);
    await save(
      (rowVersion) => p.save({ rowVersion, items }),
      (err) => placeFieldErrors(form, err),
    );
  };

  return (
    <GuardedForm form={form} unsaved={unsaved} disabled={locked}>
      {notice}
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
                      {p.record.canEdit && (
                        <Button
                          aria-label="Remove row"
                          icon={<DeleteOutlined />}
                          onClick={() => remove(r.name)}
                        />
                      )}
                    </Space>
                  </Form.Item>
                </Col>
              </GridRow>
            ))}
            {p.record.canEdit && (
              <Space>
                <Button
                  icon={<PlusOutlined />}
                  // undefined, not false: an explicit false would override a locked form
                  disabled={rows.length >= p.max || undefined}
                  onClick={() => add(p.newItem())}
                >
                  {p.addLabel}
                </Button>
                <Button type="primary" loading={saving} onClick={() => void submit()}>
                  Save
                </Button>
              </Space>
            )}
          </>
        )}
      </Form.List>
    </GuardedForm>
  );
}
