// Copy some shows, or all shows of a day, to other dates (mockups Copy-Paste-Schedule and Bulk-Copy-Schedule).
// Copies are drafts. The server checks every copy; the result lists those made and those skipped.
import { useState } from 'react';
import { Alert, App as AntApp, Button, Checkbox, Form, Input, Modal, Select, Space } from 'antd';
import type { CopyShowsResultItemsItem, Show } from '../api/generated/backoffice';
import { useAfterSave } from '../lib/afterSave';
import { validated } from '../lib/forms';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { copyAll, MAX_DATES } from './bulk';
import type { BulkResult, CopyRequest } from './bulk';
import { addDays, dayLabel, daysBetween, isDay } from './dates';
import { ResultList } from './ResultList';
import { refusalText } from './showErrors';
import type { CinemaClock, ScreenRow } from './timeline';

export interface CopySource {
  /** the business date to copy, or null for the shows themselves */
  day: string | null;
  shows: Show[];
}
interface Values {
  dates: string[];
  screenIds?: number[];
  time?: string;
}

/** Target dates: a range, less the dates ticked off. The value is the ticked dates. */
function DatesField({
  id,
  value = [],
  onChange,
  first,
}: {
  id?: string;
  value?: string[];
  onChange?: (dates: string[]) => void;
  first: string;
}) {
  const [range, setRange] = useState({ from: first, to: first });
  const days = daysBetween(range.from, range.to, MAX_DATES);
  const change = (next: { from: string; to: string }) => {
    setRange(next);
    onChange?.(daysBetween(next.from, next.to, MAX_DATES) ?? []);
  };
  const problem =
    !isDay(range.from) || !isDay(range.to) || range.to < range.from
      ? 'Choose a first and a last date.'
      : days === null
        ? `At most ${String(MAX_DATES)} dates at a time.`
        : null;
  return (
    <div id={id}>
      <Space wrap style={{ marginBottom: 8 }}>
        <Input
          type="date"
          aria-label="First date"
          value={range.from}
          onChange={(e) => change({ ...range, from: e.target.value })}
        />
        to
        <Input
          type="date"
          aria-label="Last date"
          value={range.to}
          onChange={(e) => change({ ...range, to: e.target.value })}
        />
      </Space>
      {problem ? (
        <Alert type="warning" showIcon title={problem} />
      ) : (
        <Checkbox.Group
          value={value}
          onChange={(v) => onChange?.([...(v as string[])].sort())}
          options={(days ?? []).map((d) => ({ value: d, label: dayLabel(d) }))}
        />
      )}
    </div>
  );
}

export function CopyDialog({
  source,
  clock,
  screens,
  onClose,
}: {
  source: CopySource;
  clock: CinemaClock;
  screens: ScreenRow[];
  onClose: () => void;
}) {
  const { message } = AntApp.useApp();
  const afterSave = useAfterSave();
  const [form] = Form.useForm<Values>();
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<BulkResult<CopyShowsResultItemsItem> | null>(null);
  const { day, shows } = source;
  const first = addDays(day ?? shows[0]!.businessDate, 1);
  const only = day === null && shows.length === 1;

  const send = async () => {
    const v = await validated<Values>(form);
    if (!v) return;
    const screenIds = v.screenIds?.length ? { screenIds: v.screenIds } : {};
    const request: CopyRequest =
      day === null
        ? {
            kind: 'shows',
            showIds: shows.map((s) => s.id),
            ...screenIds,
            ...(v.time ? { time: v.time.slice(0, 5) } : {}),
          }
        : { kind: 'day', cinemaId: clock.cinemaId, fromDate: day, ...screenIds };
    const perDate =
      day === null
        ? shows.length * (v.screenIds?.length || 1)
        : shows.filter((s) => !v.screenIds?.length || v.screenIds.includes(s.screenId)).length;
    setSending(true);
    const answer = await copyAll(request, v.dates, perDate);
    setSending(false);
    if (answer.error && !answer.items.length) {
      const rest = placeFieldErrors(form, answer.error);
      if (rest) void message.error(rest);
    } else setResult(answer);
    // also after an error: some dates may have been copied before it
    await afterSave('shows');
  };

  const titles = new Map(shows.map((s) => [s.id, s.movieTitle]));
  const names = new Map([
    ...shows.map((s) => [s.screenId, s.screenName] as const),
    ...screens.map((s) => [s.id, s.name] as const),
  ]);
  const title =
    day !== null
      ? `Copy ${dayLabel(day)} to other dates`
      : only
        ? `Copy ${shows[0]!.movieTitle}, ${shows[0]!.time}`
        : `Copy ${String(shows.length)} shows`;
  return (
    <Modal
      open
      width={720}
      title={title}
      mask={{ closable: false }}
      onCancel={() => !sending && onClose()}
      footer={
        result ? (
          <Button type="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <Space>
            <Button disabled={sending} onClick={onClose}>
              Back
            </Button>
            <Button type="primary" loading={sending} onClick={() => void send()}>
              Copy
            </Button>
          </Space>
        )
      }
    >
      {result ? (
        <ResultList
          done="Created"
          refused="Skipped"
          error={result.error}
          rows={result.items.map((c) => ({
            key: [c.sourceShowId, c.businessDate, c.screenId].join('|'),
            show: `${titles.get(c.sourceShowId) ?? `#${String(c.sourceShowId)}`}, ${dayLabel(c.businessDate)} ${c.time}, ${names.get(c.screenId) ?? `#${String(c.screenId)}`}`,
            refused: c.error ? refusalText(c.error, clock.timeZone) : null,
          }))}
        />
      ) : (
        <Form<Values> form={form} layout="vertical" disabled={sending} initialValues={{ dates: [first] }}>
          <p>
            Copies are drafts with the same prices and sales channels.
            {day !== null && ' Cancelled shows are left out.'}
          </p>
          <Form.Item
            name="dates"
            label="To these business dates"
            rules={[{ required: true, type: 'array', min: 1, message: 'Choose at least one date' }]}
          >
            <DatesField first={first} />
          </Form.Item>
          <Form.Item
            name="screenIds"
            label={day === null ? 'To these screens' : 'Only these screens'}
            extra={
              day === null
                ? 'Each screen gets every show. Empty = the same screen as now'
                : 'Empty = all screens'
            }
          >
            <Select
              mode="multiple"
              optionFilterProp="label"
              options={screens.filter((s) => s.isActive).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Form.Item>
          {only && (
            <Form.Item name="time" label="New start time" extra="Cinema clock. Empty = the same time as now">
              <Input type="time" />
            </Form.Item>
          )}
        </Form>
      )}
    </Modal>
  );
}
