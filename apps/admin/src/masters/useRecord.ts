// Load/save one master record for the tabbed detail pages. The record's rowVersion is shared by
// the main form and every sub-resource tab: each save returns the new one, so tabs saved one
// after another never send a stale version, and a concurrent edit by someone else is a 409.
import { useCallback, useEffect, useState } from 'react';
import type { FormInstance } from 'antd';
import { duplicateField, isStale, serverFieldErrors } from '../api/errors';
import { allFields } from './resources';
import type { MasterResource, Row } from './resources';
import { toBody, toFormValues } from './fields';
import { validated } from '../lib/forms';

export interface SaveOutcome {
  ok: boolean;
  stale: boolean;
  /** error not shown on a field (toast it) */
  error?: unknown;
}

/** Puts 400 details / a DUPLICATE field on the form; reports whether anything was placed. */
export function placeFieldErrors(form: FormInstance, err: unknown): boolean {
  const errors = serverFieldErrors(err);
  const dup = duplicateField(err);
  if (dup) errors.push({ name: [dup], errors: [`This ${dup} is already in use`] });
  if (errors.length) form.setFields(errors);
  return errors.length > 0;
}

export function useRecord(resource: MasterResource, id: number | null, form: FormInstance) {
  const [row, setRow] = useState<Row | null>(null);
  const [loading, setLoading] = useState(id !== null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const fields = allFields(resource.groups);

  const load = useCallback(async () => {
    if (id === null) return;
    setLoading(true);
    try {
      const fresh = (await resource.api.get(id as never)).data as Row;
      setRow(fresh);
      form.setFieldsValue(toFormValues(fresh, fields));
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, [id, resource, form]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Main form save: create or whole-record update with the current rowVersion. */
  const save = async (): Promise<SaveOutcome & { row?: Row }> => {
    const values = await validated(form);
    if (!values) return { ok: false, stale: false };
    const body = toBody(values, fields);
    try {
      const res =
        id === null
          ? await resource.api.create(body as never)
          : await resource.api.update(id as never, { ...body, rowVersion: row?.rowVersion } as never);
      const saved = res.data as Row;
      setRow(saved);
      form.setFieldsValue(toFormValues(saved, fields));
      return { ok: true, stale: false, row: saved };
    } catch (err) {
      if (isStale(err)) return { ok: false, stale: true };
      return placeFieldErrors(form, err)
        ? { ok: false, stale: false }
        : { ok: false, stale: false, error: err };
    }
  };

  /** A sub-resource tab returned the record's new rowVersion. */
  // Same object when nothing changed: a tab reload reports the version it read, and a new row
  // object would re-render the page and re-run the tab's load (A7.1).
  const bumpRowVersion = useCallback(
    (rowVersion: string) => setRow((r) => (r && r.rowVersion !== rowVersion ? { ...r, rowVersion } : r)),
    [],
  );

  return { row, loading, loadError, load, save, bumpRowVersion };
}
