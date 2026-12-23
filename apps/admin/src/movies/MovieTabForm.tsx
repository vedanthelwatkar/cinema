// A movie tab that isn't a plain row list (classification, media, sales channels): load into a
// form, save the whole tab with the movie's rowVersion, show a stale-write prompt, and place the
// server's 400 details on the matching fields. The server owns every rule.
import { useCallback } from 'react';
import type { ReactNode } from 'react';
import { Button, Form } from 'antd';
import type { FormInstance } from 'antd';
import { GuardedForm } from '../lib/GuardedForm';
import { validated } from '../lib/forms';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { useVersionedTab } from '../masters/useVersionedTab';
import type { RecordLink } from '../masters/useVersionedTab';

export interface MovieTabFormProps<V> {
  /** server data → form values; must include rowVersion */
  load: () => Promise<V & { rowVersion: string }>;
  /** form values + the movie rowVersion → saved data (with its new rowVersion) */
  save: (values: V, rowVersion: string) => Promise<V & { rowVersion: string }>;
  record: RecordLink;
  /** `markUnsaved`: call it after changing a value from code (typing is noticed by itself) */
  children: (form: FormInstance<V>, markUnsaved: () => void) => ReactNode;
}

export function MovieTabForm<V extends object>(p: MovieTabFormProps<V>) {
  const [form] = Form.useForm<V>();
  const { save, saving, unsaved, notice, locked } = useVersionedTab(
    p.record,
    p.load,
    useCallback(
      (data: V & { rowVersion: string }) =>
        form.setFieldsValue(data as Parameters<typeof form.setFieldsValue>[0]),
      [form],
    ),
  );

  const submit = async () => {
    if (!(await validated(form))) return;
    // The whole store, not only mounted fields (e.g. channel ids shown as text, not inputs).
    const values = form.getFieldsValue(true) as V;
    await save(
      (rowVersion) => p.save(values, rowVersion),
      (err) => placeFieldErrors(form, err),
    );
  };

  return (
    <GuardedForm form={form} unsaved={unsaved} disabled={locked}>
      {notice}
      {p.children(form, unsaved.mark)}
      {p.record.canEdit && (
        <Button type="primary" loading={saving} onClick={() => void submit()}>
          Save
        </Button>
      )}
    </GuardedForm>
  );
}
