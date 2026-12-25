// Seat blocks (mockup ScreenCategory_Layout 9–10): pick seats of a layout version (in use or
// scheduled; each version has its own seats) on the map,
// a reason and a date-time range in the cinema's time zone, then block them in one request.
// Active blocks are hatched on the map; blocks are released one by one or
// several at once, and a seat's status
// history is one click away. The server decides overlaps and which seats are valid.
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
  Tag,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import type {
  ScreenLayoutDetail,
  ScreenLayoutPage,
  SeatBlock,
  SeatBlockList,
  SeatBlockPage,
  SeatBlocksReleased,
  SeatStatusHistoryPage,
} from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError } from '../api/errors';
import { enumOptions } from '../lib/labels';
import { useLastRealPage } from '../lib/listParams';
import { formatDateTime, tryZonedToUtc } from '../lib/time';
import { listAll } from '../masters/resources';
import {
  blockableVersions,
  blockedCells,
  blockRefusal,
  dayAllowed,
  heldText,
  isOver,
  otherLayoutsText,
  versionToday,
} from './seatBlocks';
import { SeatCanvas } from './SeatCanvas';
import type { Category } from './useCategories';
import { fromSeats, key } from './layoutModel';

const REASONS = enumOptions(api.CreateSeatBlocksBodyReason);
const MAX_RELEASE = 1000;

export function SeatBlocksTab({
  screenId,
  timeZone,
  categories,
  canCreate,
  canEdit,
}: {
  screenId: number;
  timeZone: string;
  categories: Category[];
  /** Block seats. */
  canCreate: boolean;
  /** Release blocked seats. */
  canEdit: boolean;
}) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [versionId, setVersionId] = useState<number | null>(null);
  const [activeOnly, setActiveOnly] = useState(true);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [toRelease, setToRelease] = useState<number[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const [reason, setReason] = useState<string>('BROKEN');
  const [range, setRange] = useState<[string, string]>(['', '']);
  const [pickerKey, setPickerKey] = useState(0);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [held, setHeld] = useState<SeatBlockList['heldSeats']>([]);
  const [elsewhere, setElsewhere] = useState<SeatBlockList['otherLayouts']>([]);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<{ label: string; data: SeatStatusHistoryPage } | null>(null);

  const versions = useQuery({
    queryKey: ['seat-blocks', screenId, 'versions'],
    queryFn: async () => {
      const list = (await api.listScreenLayouts(screenId, { pageSize: 100 })).data as ScreenLayoutPage;
      return blockableVersions(list.items);
    },
  });
  // The version in use today unless another is chosen; a first layout may start later.
  const version = versions.data?.find((v) => v.id === versionId) ?? versionToday(versions.data ?? []);
  // Picked seats are places on one version's map; on another version they would be other seats.
  useEffect(() => setSelected(new Set()), [version?.id]);
  const detail = useQuery({
    queryKey: ['seat-blocks', screenId, 'layout', version?.id],
    enabled: version !== undefined,
    queryFn: async () => (await api.getScreenLayout(screenId, version!.id)).data as ScreenLayoutDetail,
  });
  const current = detail.data;
  const blocks = useQuery({
    queryKey: ['seat-blocks', screenId, 'blocks', { page, activeOnly }],
    placeholderData: (previous) => previous,
    queryFn: async () =>
      (await api.listSeatBlocks(screenId, { page, pageSize: 25, ...(activeOnly ? { active: true } : {}) }))
        .data as SeatBlockPage,
  });
  useLastRealPage(blocks.data, setPage);
  // Every active block, for the map; the table below shows one page (A84).
  const activeBlocks = useQuery({
    queryKey: ['seat-blocks', screenId, 'blocks', 'map'],
    queryFn: async () =>
      (await listAll((p: api.ListSeatBlocksParams) => api.listSeatBlocks(screenId, p), {
        active: true,
      })) as unknown as SeatBlockPage['items'],
  });
  const reloadBlocks = () => qc.invalidateQueries({ queryKey: ['seat-blocks', screenId, 'blocks'] });
  const loadError = versions.error ?? detail.error ?? blocks.error ?? activeBlocks.error;

  const layout = useMemo(() => (current ? fromSeats(current.grid, current.seats) : null), [current]);
  const seatAt = useMemo(() => new Map((current?.seats ?? []).map((s) => [key(s.x, s.y), s])), [current]);
  const cellOf = useMemo(() => new Map((current?.seats ?? []).map((s) => [s.id, key(s.x, s.y)])), [current]);
  const colors = useMemo(() => new Map(categories.map((c) => [c.id, c.colorHex])), [categories]);
  const blocked = useMemo(() => blockedCells(activeBlocks.data ?? [], cellOf), [activeBlocks.data, cellOf]);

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
    setHeld([]);
    setElsewhere([]);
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
      const res = await api.createSeatBlocks(screenId, {
        seatIds,
        reason: reason as api.CreateSeatBlocksBodyReason,
        fromUtc,
        toUtc,
        note: note || null,
      });
      const made = res.data as SeatBlockList;
      setHeld(made.heldSeats);
      setElsewhere(made.otherLayouts);
      void message.success(`${made.items.length} seat(s) blocked`);
      setSelected(new Set());
      setNote('');
      setRange(['', '']);
      setPickerKey((k) => k + 1);
      await reloadBlocks();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFLICT') {
        setProblem(blockRefusal(err, timeZone));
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

  const run = async (call: () => Promise<string>) => {
    try {
      void message.success(await call());
      setToRelease([]);
    } catch (err) {
      // Blocks that can't be released any more leave the selection, or every later try would fail on them.
      const gone =
        err instanceof ApiError ? (err.details as { blockIds?: number[] } | undefined)?.blockIds : undefined;
      if (Array.isArray(gone)) setToRelease((ids) => ids.filter((x) => !gone.includes(x)));
      void message.error(describeError(err));
    }
    await reloadBlocks();
  };
  const release = (b: SeatBlock) =>
    run(async () => {
      await api.releaseSeatBlock(screenId, b.id);
      return `${b.seatLabel ?? 'Seat'} released`;
    });
  /** All or none, in one request. */
  const releaseSelected = () =>
    run(async () => {
      const res = await api.releaseSeatBlocks(screenId, { blockIds: toRelease });
      return `${(res.data as SeatBlocksReleased).released} seat block(s) released`;
    });

  const showHistory = async (b: SeatBlock) => {
    try {
      const res = await api.listSeatStatusHistory(screenId, b.seatId, { pageSize: 100 });
      setHistory({ label: b.seatLabel ?? `#${b.seatId}`, data: res.data as SeatStatusHistoryPage });
    } catch (err) {
      void message.error(describeError(err));
    }
  };

  if (loadError)
    return (
      <Alert
        type="error"
        showIcon
        title={describeError(loadError)}
        action={
          <Button onClick={() => void qc.resetQueries({ queryKey: ['seat-blocks', screenId] })}>
            Try again
          </Button>
        }
      />
    );
  if (versions.data && !version)
    return (
      <Alert type="info" showIcon title="Publish a seat layout for this screen before blocking seats." />
    );

  return (
    <div>
      {versions.data && versions.data.length > 1 && (
        <Space wrap style={{ marginBottom: 12 }}>
          <Select
            aria-label="Layout version"
            style={{ minWidth: 280 }}
            value={version?.id}
            onChange={(v) => {
              setVersionId(v);
              // another version has other seats
              setSelected(new Set());
            }}
            options={versions.data.map((v) => ({
              value: v.id,
              label: `v${v.version} · from ${v.effectiveFrom ?? '—'}${v.effectiveTo ? ` to ${v.effectiveTo}` : ''}`,
            }))}
          />
          {version?.effectiveTo && (
            <Typography.Text type="secondary">
              This layout&apos;s last day is {version.effectiveTo}: a block must end with it. Block the next
              layout&apos;s seats separately.
            </Typography.Text>
          )}
        </Space>
      )}
      {canCreate && (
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
      )}
      {problem && <Alert type="error" showIcon title={problem} style={{ marginBottom: 12 }} />}
      {held.length > 0 && (
        <Alert
          type="warning"
          showIcon
          closable={{ onClose: () => setHeld([]) }}
          title="A customer is buying some of these seats right now"
          description={`They are blocked, but that purchase may still finish: ${heldText(held)}.`}
          style={{ marginBottom: 12 }}
        />
      )}
      {elsewhere.length > 0 && (
        <Alert
          type="warning"
          showIcon
          closable={{ onClose: () => setElsewhere([]) }}
          title="Seats with these labels are still on sale, or already sold, in shows that use another layout"
          description={`${otherLayoutsText(elsewhere)}. If they are the same chairs, choose that layout version above and block them there too.`}
          style={{ marginBottom: 12 }}
        />
      )}
      {layout && (
        <div style={{ overflow: 'auto', maxHeight: 560, marginBottom: 16 }}>
          <SeatCanvas
            layout={layout}
            colors={colors}
            mode="select"
            selected={selected}
            blocked={blocked}
            onCells={canCreate && !saving ? onCells : undefined}
            onHover={setHover}
          />
        </div>
      )}
      <div style={{ minHeight: 20, fontSize: 12 }} aria-live="polite">
        {hover && seatAt.has(hover)
          ? `${seatAt.get(hover)!.label}${selected.has(hover) ? ', picked' : ''}${blocked.has(hover) ? ', has a block' : ''}`
          : ''}
      </div>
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
        {toRelease.length > 0 && (
          <Popconfirm
            title={`Release ${toRelease.length} seat block(s)?`}
            onConfirm={() => void releaseSelected()}
          >
            <Button disabled={toRelease.length > MAX_RELEASE}>Release {toRelease.length} selected</Button>
          </Popconfirm>
        )}
      </Space>
      <Table<SeatBlock>
        rowKey="id"
        size="small"
        loading={blocks.isFetching}
        dataSource={blocks.data?.items ?? []}
        {...(canEdit
          ? {
              rowSelection: {
                selectedRowKeys: toRelease,
                preserveSelectedRowKeys: true,
                onChange: (keys: React.Key[]) => setToRelease(keys.map(Number)),
                getCheckboxProps: (b: SeatBlock) => ({
                  disabled: isOver(b, Date.now()),
                  'aria-label': `Select ${b.seatLabel ?? 'seat'}`,
                }),
              },
            }
          : {})}
        pagination={{
          current: blocks.data?.page ?? 1,
          pageSize: 25,
          total: blocks.data?.total ?? 0,
          onChange: setPage,
        }}
        columns={[
          {
            key: 'seat',
            title: 'Seat',
            render: (_, b) => (
              <Space size={4}>
                {b.seatLabel}
                {b.carriedFromId !== null && (
                  <Tag title="The same block on a later layout version. They are released together.">
                    Carried over
                  </Tag>
                )}
              </Space>
            ),
          },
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
                {canEdit && !isOver(b, Date.now()) && (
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
            {
              key: 'period',
              title: 'Blocked',
              render: (_, h) =>
                h.blockFromUtc
                  ? `${formatDateTime(h.blockFromUtc, timeZone)} – ${h.blockToUtc ? formatDateTime(h.blockToUtc, timeZone) : 'open'}`
                  : '',
            },
            { key: 'note', title: 'Note', dataIndex: 'note' },
          ]}
        />
      </Modal>
    </div>
  );
}
