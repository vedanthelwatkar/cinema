// Load / save of one tab of a tabbed record. Every tab saves as a whole with the RECORD's
// rowVersion, shared by the main form and all tabs, so two rules keep one person's save from
// undoing another's (D87):
//  - only our own save moves the page to a new version. A tab that loads a version the page
//    doesn't know shows data newer than the other forms on the page: the page says so and
//    reloads everything together; it never quietly adopts the version.
//  - a tab that couldn't load stays locked: saving its empty form would delete the whole list.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, App as AntApp, Button } from 'antd';
import { describeError, isStale } from '../api/errors';
import { useUnsaved } from '../lib/unsaved';

/** What a tab needs from the record page it belongs to. */
export interface RecordLink {
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
  /** the record changed elsewhere: the page offers a reload of all its forms */
  onStale: (message?: string) => void;
  canEdit: boolean;
}

export function useVersionedTab<D extends { rowVersion: string }>(
  record: RecordLink,
  load: () => Promise<D>,
  fill: (data: D) => void,
) {
  const { message } = AntApp.useApp();
  const unsaved = useUnsaved();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Parents pass inline callbacks: a ref keeps the load effect tied to `load` alone (A7.1).
  const latest = useRef({ record, fill });
  latest.current = { record, fill };

  useEffect(() => {
    let live = true;
    const before = latest.current.record.rowVersion;
    setLoading(true);
    setLoadError(null);
    load()
      .then((data) => {
        if (!live) return;
        const now = latest.current;
        now.fill(data);
        // `now`: another tab of this page may have saved while this one was loading.
        if (data.rowVersion !== before && data.rowVersion !== now.record.rowVersion) now.record.onStale();
      })
      .catch((err: unknown) => live && setLoadError(err))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [load, attempt]);

  /**
   * `call` answers null when the user changed their mind: nothing was sent, the edits stay.
   * `onError` may show the error itself (on the fields); it returns the text still to show, or null.
   */
  const save = useCallback(
    async (
      call: (rowVersion: string) => Promise<D | null>,
      onError: (err: unknown) => string | null = describeError,
    ) => {
      setSaving(true);
      // The record this save is for: the page may show another one when the answer comes.
      const { record } = latest.current;
      try {
        const data = await call(record.rowVersion);
        if (data === null) return;
        latest.current.fill(data);
        unsaved.clear();
        record.onSaved(data.rowVersion);
        void message.success('Saved');
      } catch (err) {
        if (isStale(err)) record.onStale();
        else {
          const rest = onError(err);
          if (rest) void message.error(rest);
        }
      } finally {
        setSaving(false);
      }
    },
    [message, unsaved],
  );

  const failed = loadError !== null;
  const notice: ReactNode = failed ? (
    <Alert
      type="error"
      showIcon
      title={describeError(loadError)}
      action={
        <Button disabled={false} onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      }
      style={{ marginBottom: 16 }}
    />
  ) : null;

  return {
    save,
    saving,
    unsaved,
    notice,
    /** locked while loading, after a failed load, while saving (edits would be lost), without the permission */
    locked: loading || failed || saving || !record.canEdit,
  };
}
