// While shows are being picked: how many, and what can be done with them together.
import { useState } from 'react';
import { Button, Modal, Space, Typography } from 'antd';
import type { OpenShowsResultItemsItem, Show } from '../api/generated/backoffice';
import { useCan } from '../auth/useCan';
import { useAfterSave } from '../lib/afterSave';
import { openAll } from './bulk';
import type { BulkResult } from './bulk';
import { dayLabel } from './dates';
import { ResultList } from './ResultList';
import { refusalText } from './showErrors';

export function SelectionBar({
  shows,
  picked,
  timeZone,
  onPick,
  onCopy,
  onDone,
}: {
  /** the shows on screen */
  shows: Show[];
  picked: Set<number>;
  timeZone: string;
  onPick: (ids: number[]) => void;
  onCopy: (shows: Show[]) => void;
  onDone: () => void;
}) {
  const mayEdit = useCan('Schedules', 'edit');
  const mayCreate = useCan('Schedules', 'create');
  const afterSave = useAfterSave();
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<(BulkResult<OpenShowsResultItemsItem> & { shows: Show[] }) | null>(
    null,
  );
  const chosen = shows.filter((s) => picked.has(s.id));
  const drafts = chosen.filter((s) => s.status === 'DRAFT');

  const open = async () => {
    setSending(true);
    const answer = await openAll(drafts);
    setSending(false);
    setResult({ ...answer, shows: drafts });
    // the refused ones stay picked, to be corrected and tried again
    const opened = new Set(answer.items.filter((r) => r.opened).map((r) => r.id));
    onPick(chosen.filter((s) => !opened.has(s.id)).map((s) => s.id));
    await afterSave('shows');
  };
  const nameOf = (id: number) => {
    const s = result?.shows.find((x) => x.id === id);
    return s ? `${s.movieTitle}, ${dayLabel(s.businessDate)} ${s.time}, ${s.screenName}` : `#${String(id)}`;
  };
  return (
    <Space wrap role="group" aria-label="Selected shows" style={{ marginBottom: 12 }}>
      <Typography.Text strong aria-live="polite">
        {chosen.length} selected
      </Typography.Text>
      <Button
        disabled={sending}
        onClick={() => onPick(shows.filter((s) => s.status === 'DRAFT').map((s) => s.id))}
      >
        Select all drafts
      </Button>
      {mayEdit && (
        <Button type="primary" loading={sending} disabled={!drafts.length} onClick={() => void open()}>
          Open {drafts.length} {drafts.length === 1 ? 'draft' : 'drafts'} for sale
        </Button>
      )}
      {mayCreate && (
        <Button disabled={!chosen.length || sending} onClick={() => onCopy(chosen)}>
          Copy {chosen.length} {chosen.length === 1 ? 'show' : 'shows'}
        </Button>
      )}
      <Button disabled={sending} onClick={onDone}>
        Stop selecting
      </Button>
      {result && (
        <Modal
          open
          width={720}
          title="Opening shows"
          onCancel={() => setResult(null)}
          footer={
            <Button type="primary" onClick={() => setResult(null)}>
              Done
            </Button>
          }
        >
          <ResultList
            done="Opened"
            refused="Not opened"
            error={result.error}
            rows={result.items.map((r) => ({
              key: String(r.id),
              show: nameOf(r.id),
              refused: r.opened ? null : r.error ? refusalText(r.error, timeZone) : 'Unknown reason',
            }))}
          />
        </Modal>
      )}
    </Space>
  );
}
