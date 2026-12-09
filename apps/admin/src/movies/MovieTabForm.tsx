// A movie tab that isn't a plain row list (classification, media, sales channels): load into a
// form, save the whole tab with the movie's rowVersion, show a stale-write prompt, and place the
// server's 400 details on the matching fields. The server owns every rule.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, App as AntApp, Button, Form } from 'antd';
import type { FormInstance } from 'antd';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { placeFieldErrors } from '../masters/useRecord';
import { validated } from '../lib/forms';

export interface MovieTabFormProps<V> {
  /** server data → form values; must include rowVersion */
  load: () => Promise<V & { rowVersion: string }>;
  /** form values + the movie rowVersion → saved data (with its new rowVersion) */
  save: (values: V, rowVersion: string) => Promise<V & { rowVersion: string }>;
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
  children: (form: FormInstance<V>) => ReactNode;
}

export function MovieTabForm<V extends object>(p: MovieTabFormProps<V>) {
  const [form] = Form.useForm<V>();
  const { message } = AntApp.useApp();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const { load } = p;
  // Parents pass inline callbacks: a ref keeps reload stable.
  const onSaved = useRef(p.onSaved);
  onSaved.current = p.onSaved;

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const data = await load();
      form.setFieldsValue(data as never);
      // The page's rowVersion must follow what was loaded (after a STALE_WRITE it is behind; A81).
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
    if (!(await validated(form))) return;
    // The whole store, not only mounted fields (e.g. channel ids shown as text, not inputs).
    const values = form.getFieldsValue(true) as V;
    setSaving(true);
    try {
      const data = await p.save(values, p.rowVersion);
      form.setFieldsValue(data as never);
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
      {p.children(form)}
      <Button type="primary" loading={saving} onClick={() => void submit()}>
        Save
      </Button>
    </Form>
  );
}
