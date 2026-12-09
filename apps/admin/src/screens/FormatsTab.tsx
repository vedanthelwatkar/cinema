// Supported movie formats of a screen: one multi-select saved as a whole list with the screen's
// rowVersion (shared with the main form and the other tabs).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, App as AntApp, Button, Select, Space } from 'antd';
import { useQuery } from '@tanstack/react-query';
import * as api from '../api/generated/backoffice';
import type { MovieFormatPage, ScreenFormats } from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { listAll } from '../masters/resources';

export function FormatsTab({
  screenId,
  rowVersion,
  onSaved,
}: {
  screenId: number;
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [ids, setIds] = useState<number[]>([]);
  const [stale, setStale] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formats = useQuery({
    queryKey: ['movie-formats', 'all'],
    queryFn: async () =>
      (await listAll(api.listMovieFormats as never)) as unknown as MovieFormatPage['items'],
    staleTime: 60_000,
  });

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const load = useCallback(async () => {
    try {
      const data = (await api.getScreenFormats(screenId)).data as ScreenFormats;
      setIds(data.movieFormatIds);
      // After a STALE_WRITE the parent's rowVersion is behind: take the reloaded one (R24).
      onSavedRef.current(data.rowVersion);
      setStale(false);
    } catch (err) {
      void message.error(describeError(err));
    }
  }, [screenId, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try {
      const res = (await api.replaceScreenFormats(screenId, { rowVersion, movieFormatIds: ids }))
        .data as ScreenFormats;
      setIds(res.movieFormatIds);
      onSaved(res.rowVersion);
      void message.success('Formats saved');
    } catch (err) {
      if (isStale(err)) setStale(true);
      else if (err instanceof ApiError && err.status === 400 && Array.isArray(err.details))
        setProblem(
          (err.details as { path?: string; message?: string }[])
            .map((d) => {
              const m = /^body\.movieFormatIds\.(\d+)$/.exec(String(d.path));
              const f = m ? formats.data?.find((x) => x.id === ids[Number(m[1])]) : null;
              return `${f?.name ?? String(d.path)} ${String(d.message)}`;
            })
            .join('; '),
        );
      else void message.error(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      {stale && (
        <Alert
          type="warning"
          showIcon
          message={STALE_MESSAGE}
          action={<Button onClick={() => void load()}>Reload</Button>}
        />
      )}
      {problem && <Alert type="error" showIcon message={problem} />}
      <Select
        mode="multiple"
        aria-label="Movie formats"
        style={{ width: '100%', maxWidth: 560 }}
        value={ids}
        onChange={setIds}
        loading={formats.isLoading}
        options={(formats.data ?? [])
          .filter((f) => f.isActive || ids.includes(f.id))
          .map((f) => ({ value: f.id, label: f.isActive ? f.name : `${f.name} (inactive)` }))}
      />
      <Button type="primary" loading={saving} onClick={() => void save()}>
        Save
      </Button>
    </Space>
  );
}
