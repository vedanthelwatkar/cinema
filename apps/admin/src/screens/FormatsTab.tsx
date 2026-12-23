// Supported movie formats of a screen: one multi-select saved as a whole list with the screen's
// rowVersion (shared with the main form and the other tabs).
import { useCallback, useState } from 'react';
import { Alert, Button, Select, Space } from 'antd';
import { useQuery } from '@tanstack/react-query';
import * as api from '../api/generated/backoffice';
import type { MovieFormatPage, ScreenFormats } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { ApiError } from '../api/http';
import { listAll } from '../masters/resources';
import { useVersionedTab } from '../masters/useVersionedTab';
import type { RecordLink } from '../masters/useVersionedTab';

export function FormatsTab({ screenId, record }: { screenId: number; record: RecordLink }) {
  const [ids, setIds] = useState<number[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const tab = useVersionedTab(
    record,
    useCallback(async () => (await api.getScreenFormats(screenId)).data as ScreenFormats, [screenId]),
    (data) => setIds(data.movieFormatIds),
  );
  const formats = useQuery({
    queryKey: ['movie-formats', 'all'],
    queryFn: async () => (await listAll(api.listMovieFormats)) as unknown as MovieFormatPage['items'],
    staleTime: 60_000,
  });

  const save = () => {
    setProblem(null);
    return tab.save(
      async (rowVersion) =>
        (await api.replaceScreenFormats(screenId, { rowVersion, movieFormatIds: ids })).data as ScreenFormats,
      (err) => {
        if (!(err instanceof ApiError) || err.status !== 400 || !Array.isArray(err.details))
          return describeError(err);
        setProblem(
          (err.details as { path?: string; message?: string }[])
            .map((d) => {
              const m = /^body\.movieFormatIds\.(\d+)$/.exec(String(d.path));
              const f = m ? formats.data?.find((x) => x.id === ids[Number(m[1])]) : null;
              return `${f?.name ?? String(d.path)} ${String(d.message)}`;
            })
            .join('; '),
        );
        return null;
      },
    );
  };

  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      {tab.notice}
      {problem && <Alert type="error" showIcon title={problem} />}
      <Select
        mode="multiple"
        aria-label="Movie formats"
        style={{ width: '100%', maxWidth: 560 }}
        value={ids}
        disabled={tab.locked}
        onChange={(v) => {
          tab.unsaved.mark();
          setIds(v);
        }}
        loading={formats.isLoading}
        options={(formats.data ?? [])
          .filter((f) => f.isActive || ids.includes(f.id))
          .map((f) => ({ value: f.id, label: f.isActive ? f.name : `${f.name} (inactive)` }))}
      />
      {record.canEdit && (
        <Button type="primary" loading={tab.saving} disabled={tab.locked} onClick={() => void save()}>
          Save
        </Button>
      )}
    </Space>
  );
}
