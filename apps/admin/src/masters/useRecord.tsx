// One tabbed record page (company, cinema, screen, movie): load, save, the stale banner, and the
// link its tabs share. Each save returns the record's new rowVersion, so tabs saved one after
// another never send a stale version, and a concurrent edit by someone else is a 409.
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { App as AntApp, Button } from 'antd';
import type { FormInstance } from 'antd';
import { describeError, duplicateField, isStale, serverFieldErrors, STALE_MESSAGE } from '../api/errors';
import { useCanEditResource } from './useCanEditResource';
import { validated } from '../lib/forms';
import { GuardedForm } from '../lib/GuardedForm';
import { hasUnsaved, useUnsaved } from '../lib/unsaved';
import { FieldsGrid, newRecordValues, toBody, toFormValues } from './fields';
import { allFields } from './resources';
import type { MasterResource, Row } from './resources';
import type { RecordLink } from './useVersionedTab';

/** Puts 400 details / a DUPLICATE field on the form; reports whether anything was placed. */
export function placeFieldErrors(form: FormInstance, err: unknown): boolean {
  const errors = serverFieldErrors(err);
  const dup = duplicateField(err);
  if (dup) errors.push({ name: [dup], errors: [`This ${dup} is already in use`] });
  if (errors.length) form.setFields(errors);
  return errors.length > 0;
}

export function useRecord(resource: MasterResource, id: number | null, form: FormInstance) {
  const { message } = AntApp.useApp();
  const navigate = useNavigate();
  const unsaved = useUnsaved();
  const canEdit = useCanEditResource(resource);
  const [row, setRow] = useState<Row | null>(null);
  const [loading, setLoading] = useState(id !== null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState<string | null>(null);
  // Part of every tab's key: a reload starts all of them again from the server.
  const [generation, setGeneration] = useState(0);
  const fields = allFields(resource.groups);

  /** The record and every open tab, from the server; unsaved edits on the page are dropped. */
  const reload = useCallback(async () => {
    if (id === null) return;
    setLoading(true);
    try {
      const fresh = await resource.api.get(id);
      setRow(fresh);
      form.setFieldsValue(toFormValues(fresh, fields));
      unsaved.clear();
      setLoadError(null);
      setStale(null);
      setGeneration((n) => n + 1);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, [id, resource, form, unsaved]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Main form save: create or whole-record update with the current rowVersion. */
  const save = async () => {
    const values = await validated(form);
    if (!values) return;
    const body = toBody(values, fields);
    setSaving(true);
    try {
      const saved =
        id === null
          ? await resource.api.create(body)
          : await resource.api.update(id, { ...body, rowVersion: row?.rowVersion ?? null });
      setRow(saved);
      form.setFieldsValue(toFormValues(saved, fields));
      unsaved.clear();
      void message.success(`${resource.noun} saved`);
      if (id === null && resource.detailPath) void navigate(resource.detailPath(saved.id), { replace: true });
    } catch (err) {
      if (isStale(err)) setStale(STALE_MESSAGE);
      else if (!placeFieldErrors(form, err)) void message.error(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const link: RecordLink = {
    rowVersion: row?.rowVersion ?? '',
    onSaved: (rowVersion) => setRow((r) => r && { ...r, rowVersion }),
    onStale: (text = STALE_MESSAGE) => setStale(text),
    canEdit,
  };

  /**
   * Another part of the page changed the record itself (e.g. publishing a layout sets the
   * screen's capacity): show it at once (returns true), or ask first when that would drop
   * unsaved edits.
   */
  const changedElsewhere = (text: string): boolean => {
    if (hasUnsaved()) {
      setStale(text);
      return false;
    }
    void reload();
    return true;
  };

  // F13: a new record starts with the server's defaults; a loaded record overwrites them all.
  const mainForm = (initialValues?: Record<string, unknown>): ReactNode => (
    <GuardedForm
      form={form}
      unsaved={unsaved}
      disabled={saving || !canEdit}
      initialValues={{ ...newRecordValues(fields), ...initialValues }}
    >
      <FieldsGrid groups={resource.groups} />
      {canEdit && (
        <Button type="primary" loading={saving} onClick={() => void save()}>
          Save
        </Button>
      )}
    </GuardedForm>
  );

  return { row, loading, loadError, stale, reload, generation, link, changedElsewhere, mainForm };
}
