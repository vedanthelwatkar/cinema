// One tabbed record page (company, cinema, screen, movie): load, save, the stale banner, and the
// link its tabs share. Each save returns the record's new rowVersion, so tabs saved one after
// another never send a stale version, and a concurrent edit by someone else is a 409.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { App as AntApp, Button } from 'antd';
import type { FormInstance } from 'antd';
import { useAfterSave } from '../lib/afterSave';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useCanCreateResource, useCanEditResource } from './useCanEditResource';
import { validated } from '../lib/forms';
import { GuardedForm } from '../lib/GuardedForm';
import { hasUnsaved, useUnsaved } from '../lib/unsaved';
import { FieldsGrid, newRecordValues, toBody, toFormValues } from './fields';
import { allFields } from './resources';
import type { MasterResource, Row } from './resources';
import type { RecordLink } from './useVersionedTab';

/** No record's id: the page is closed. */
const LEFT = -1;

export function useRecord(resource: MasterResource, id: number | null, form: FormInstance) {
  const { message } = AntApp.useApp();
  const navigate = useNavigate();
  const unsaved = useUnsaved();
  const canEdit = useCanEditResource(resource);
  const canCreate = useCanCreateResource(resource);
  // The main form saves with the create right for a new record, the edit right for an existing one.
  const canSave = id === null ? canCreate : canEdit;
  const [row, setRow] = useState<Row | null>(null);
  const [loading, setLoading] = useState(id !== null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState<string | null>(null);
  // Part of every tab's key: a reload starts all of them again from the server.
  const [generation, setGeneration] = useState(0);
  const fields = useMemo(() => allFields(resource.groups), [resource]);
  const afterSave = useAfterSave();
  // The page stays mounted from one record to the next: an answer for the record it left must not
  // fill the one it shows.
  const shownId = useRef(id);
  shownId.current = id;
  useEffect(() => {
    shownId.current = id;
    return () => {
      shownId.current = LEFT;
    };
  }, [id]);
  const loads = useRef(0);

  /** The record and every open tab, from the server; unsaved edits on the page are dropped. */
  const reload = useCallback(async () => {
    const mine = ++loads.current;
    // Another record's tabs go at once, so none of them saves over this one.
    setRow((r) => (r && r.id === id ? r : null));
    if (id === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const fresh = await resource.api.get(id);
      if (mine !== loads.current) return;
      setRow(fresh);
      form.setFieldsValue(toFormValues(fresh, fields));
      unsaved.clear();
      setLoadError(null);
      setStale(null);
      setGeneration((n) => n + 1);
    } catch (err) {
      if (mine === loads.current) setLoadError(err);
    } finally {
      if (mine === loads.current) setLoading(false);
    }
  }, [id, resource, fields, form, unsaved]);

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
      void message.success(`${resource.noun} saved`);
      void afterSave(resource.key);
      if (shownId.current !== id) return;
      setRow(saved);
      form.setFieldsValue(toFormValues(saved, fields));
      unsaved.clear();
      if (id === null && resource.detailPath) void navigate(resource.detailPath(saved.id), { replace: true });
    } catch (err) {
      if (shownId.current !== id) void message.error(describeError(err));
      else if (isStale(err)) setStale(STALE_MESSAGE);
      else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setSaving(false);
    }
  };

  const link: RecordLink = {
    rowVersion: row?.rowVersion ?? '',
    onSaved: (rowVersion) => {
      setRow((r) => (r && r.id === id ? { ...r, rowVersion } : r));
      void afterSave(resource.key);
    },
    onStale: (text = STALE_MESSAGE) => {
      if (shownId.current === id) setStale(text);
    },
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
      disabled={saving || !canSave}
      initialValues={{ ...newRecordValues(fields), ...initialValues }}
    >
      <FieldsGrid groups={resource.groups} />
      {canSave && (
        <Button type="primary" loading={saving} onClick={() => void save()}>
          Save
        </Button>
      )}
    </GuardedForm>
  );

  return { row, loading, loadError, stale, reload, generation, link, changedElsewhere, mainForm };
}
