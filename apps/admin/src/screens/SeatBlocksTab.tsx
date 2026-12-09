// Seat blocks (mockup ScreenCategory_Layout 9–10): pick seats of the current layout on the map,
// a reason and a date-time range in the cinema's time zone, then block them in one request.
// Active blocks are hatched on the map; each block can be released, and a seat's status
// history is one click away. The server decides overlaps and which seats are valid.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  DatePicker,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import type {
  ScreenLayoutDetail,
  ScreenLayoutPage,
  SeatBlock,
  SeatBlockPage,
  SeatStatusHistoryPage,
} from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError } from '../api/errors';
import { formatDateTime, tryZonedToUtc } from '../lib/time';
import { listAll } from '../masters/resources';
import { blockedCells, dayAllowed } from './seatBlocks';
import { SeatCanvas } from './SeatCanvas';
import type { Category } from './useCategories';
import { fromSeats, key } from './layoutModel';

const REASONS = Object.values(api.CreateSeatBlocksBodyReason).map((r) => ({ value: r, label: r }));

export function SeatBlocksTab({
  screenId,
  timeZone,
  categories,
}: {
  screenId: number;
  timeZone: string;
  categories: Category[];
}) {
  const { message } = AntApp.useApp();
  const [current, setCurrent] = useState<ScreenLayoutDetail | null | undefined>(undefined);
  const [blocks, setBlocks] = useState<SeatBlockPage | null>(null);
  // Every active block, for the map; the table below shows one page (A84).
  const [activeBlocks, setActiveBlocks] = useState<SeatBlockPage['items']>([]);
  const [activeOnly, setActiveOnly] = useState(true);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState<string>('BROKEN');
  const [range, setRange] = useState<[string, string]>(['', '']);
  const [pickerKey, setPickerKey] = useState(0);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<{ label: string; data: SeatStatusHistoryPage } | null>(null);

  const loadLayout = useCallback(async () => {
    try {
      const list = (await api.listScreenLayouts(screenId, { pageSize: 100 })).data as ScreenLayoutPage;
      const cur = list.items.find((v) => v.isCurrent);
      setCurrent(cur ? ((await api.getScreenLayout(screenId, cur.id)).data as ScreenLayoutDetail) : null);
    } catch (err) {
      void message.error(describeError(err));
    }
  }, [screenId, message]);

  const loadBlocks = useCallback(async () => {
    try {
      const res = await api.listSeatBlocks(screenId, {
        page,
        pageSize: 25,
        ...(activeOnly ? { active: true } : {}),
      });
      setBlocks(res.data as SeatBlockPage);
      setActiveBlocks(
        (await listAll(((p: api.ListSeatBlocksParams) => api.listSeatBlocks(screenId, p)) as never, {
          active: true,
        })) as unknown as SeatBlockPage['items'],
      );
    } catch (err) {
      void message.error(describeError(err));
    }
  }, [screenId, page, activeOnly, message]);

  useEffect(() => {
    void loadLayout();
  }, [loadLayout]);
  useEffect(() => {
    void loadBlocks();
  }, [loadBlocks]);

  const layout = useMemo(() => (current ? fromSeats(current.grid, current.seats) : null), [current]);
  const seatAt = useMemo(() => new Map((current?.seats ?? []).map((s) => [key(s.x, s.y), s])), [current]);
  const cellOf = useMemo(() => new Map((current?.seats ?? []).map((s) => [s.id, key(s.x, s.y)])), [current]);
  const colors = useMemo(() => new Map(categories.map((c) => [c.id, c.colorHex])), [categories]);
  const blocked = useMemo(() => blockedCells(activeBlocks, cellOf), [activeBlocks, cellOf]);

  /** Click/drag toggles: a rectangle of all-selected seats is deselected, otherwise added. */
  const onCells = (keys: string[]) => {
    const seats = keys.filter((k) => seatAt.has(k));
    if (!seats.length) return;
    const next = new Set(selected);
    const allIn = seats.every((k) => next.has(k));
    for (const k of seats) {
      if (allIn) next.delete(k);
      else next.add(k);
    }
    setSelected(next);
  };

  const submit = async () => {
    setProblem(null);
    if (!selected.size || !range[0]) {
      setProblem('Pick seats on the map and a start time.');
      return;
    }
    const seatIds = [...selected].map((k) => seatAt.get(k)!.id);
    const fromUtc = tryZonedToUtc(range[0], timeZone);
    const toUtc = range[1] ? tryZonedToUtc(range[1], timeZone) : null;
    if (!fromUtc || (range[1] && !toUtc)) {
      setProblem('The period is not a valid date and time.');
      return;
    }
    setSaving(true);
    try {
      await api.createSeatBlocks(screenId, {
        seatIds,
        reason: reason as api.CreateSeatBlocksBodyReason,
        fromUtc,
        toUtc,
        note: note || null,
      });
      void message.success(`${seatIds.length} seat(s) blocked`);
      setSelected(new Set());
      setNote('');
      setRange(['', '']);
      setPickerKey((k) => k + 1);
      await loadBlocks();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFLICT') {
        const d = err.details as { reason?: string; seats?: string[] } | undefined;
        setProblem(
          d?.reason === 'OVERLAP' && d.seats
            ? `Already blocked in this period: ${d.seats.join(', ')}`
            : describeError(err),
        );
      } else if (err instanceof ApiError && err.status === 400 && Array.isArray(err.details)) {
        setProblem(
          (err.details as { path?: string; message?: string }[])
            .map((d) => {
              const m = /^body\.seatIds\.(\d+)$/.exec(String(d.path));
              const k = m ? [...selected][Number(m[1])] : undefined;
              const label = k ? seatAt.get(k)?.label : null;
              return `${label ?? String(d.path).replace(/^body\./, '')} ${String(d.message)}`;
            })
            .join('; '),
        );
      } else setProblem(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const release = async (b: SeatBlock) => {
    try {
      await api.releaseSeatBlock(screenId, b.id);
      void message.success(`${b.seatLabel ?? 'Seat'} released`);
      await loadBlocks();
    } catch (err) {
      void message.error(describeError(err));
      await loadBlocks();
    }
  };

  const showHistory = async (b: SeatBlock) => {
    try {
      const res = await api.listSeatStatusHistory(screenId, b.seatId, { pageSize: 100 });
      setHistory({ label: b.seatLabel ?? `#${b.seatId}`, data: res.data as SeatStatusHistoryPage });
    } catch (err) {
      void message.error(describeError(err));
    }
  };

  if (current === null)
    return (
      <Alert type="info" showIcon message="Publish a seat layout for this screen before blocking seats." />
    );

  return (
    <div>
      <Space wrap style={{ marginBottom: 12 }}>
        <Select
          aria-label="Reason"
          style={{ width: 120 }}
          value={reason}
          onChange={setReason}
          options={REASONS}
        />
        <DatePicker.RangePicker
          key={pickerKey}
          aria-label="Block period"
          showTime={{ format: 'HH:mm' }}
          format="YYYY-MM-DD HH:mm"
          allowEmpty={[false, true]}
          // UX only, in the cinema's zone: the server refuses a start more than 24 h back.
          disabledDate={(d) => !dayAllowed(d.format('YYYY-MM-DD'), timeZone, Date.now())}
          placeholder={['From', 'Until (open-ended)']}
          onChange={(_, s) => setRange([s[0] ?? '', s[1] ?? ''])}
        />
        <Input
          aria-label="Note"
          placeholder="Note"
          maxLength={300}
          style={{ width: 220 }}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <Button type="primary" loading={saving} onClick={() => void submit()}>
          Block {selected.size || ''} seat{selected.size === 1 ? '' : 's'}
        </Button>
        {selected.size > 0 && <Button onClick={() => setSelected(new Set())}>Clear selection</Button>}
        <Typography.Text type="secondary">Times in {timeZone}</Typography.Text>
      </Space>
      {problem && <Alert type="error" showIcon message={problem} style={{ marginBottom: 12 }} />}
      {layout && (
        <div style={{ overflow: 'auto', maxHeight: 560, marginBottom: 16 }}>
          <SeatCanvas
            layout={layout}
            colors={colors}
            mode="select"
            selected={selected}
            blocked={blocked}
            onCells={onCells}
          />
        </div>
      )}
      <Space style={{ marginBottom: 8 }}>
        <Switch
          checked={activeOnly}
          onChange={(v) => {
            setActiveOnly(v);
            setPage(1);
          }}
          checkedChildren="Active"
          unCheckedChildren="All"
          aria-label="Active blocks only"
        />
      </Space>
      <Table<SeatBlock>
        rowKey="id"
        size="small"
        dataSource={blocks?.items ?? []}
        pagination={{
          current: blocks?.page ?? 1,
          pageSize: 25,
          total: blocks?.total ?? 0,
          onChange: setPage,
        }}
        columns={[
          { key: 'seat', title: 'Seat', dataIndex: 'seatLabel' },
          { key: 'reason', title: 'Reason', dataIndex: 'reason' },
          { key: 'from', title: 'From', render: (_, b) => formatDateTime(b.fromUtc, timeZone) },
          {
            key: 'to',
            title: 'Until',
            render: (_, b) => (b.toUtc ? formatDateTime(b.toUtc, timeZone) : 'Open-ended'),
          },
          { key: 'note', title: 'Note', dataIndex: 'note' },
          {
            key: 'released',
            title: 'Released',
            render: (_, b) => formatDateTime(b.releasedAtUtc, timeZone),
          },
          {
            key: 'actions',
            title: '',
            render: (_, b) => (
              <Space>
                <Button type="link" size="small" onClick={() => void showHistory(b)}>
                  History
                </Button>
                {!b.releasedAtUtc && (
                  <Popconfirm
                    title={`Release ${b.seatLabel ?? 'this seat'}?`}
                    onConfirm={() => void release(b)}
                  >
                    <Button type="link" size="small">
                      Release
                    </Button>
                  </Popconfirm>
                )}
              </Space>
            ),
          },
        ]}
      />
      <Modal
        open={history !== null}
        title={`Seat ${history?.label ?? ''} history`}
        footer={null}
        onCancel={() => setHistory(null)}
        width={720}
      >
        <Table
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={history?.data.items ?? []}
          columns={[
            { key: 'at', title: 'When', render: (_, h) => formatDateTime(h.atUtc, timeZone) },
            { key: 'change', title: 'Change', render: (_, h) => `${h.oldStatus} → ${h.newStatus}` },
            { key: 'reason', title: 'Reason', dataIndex: 'reason' },
            { key: 'note', title: 'Note', dataIndex: 'note' },
          ]}
        />
      </Modal>
    </div>
  );
}
