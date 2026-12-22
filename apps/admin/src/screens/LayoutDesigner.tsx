// Seat layout designer (docs/frontend.md, mockup ScreenCategory_Layout): grid editor with
// click/drag tools, row labels, numbering direction, category paint, aisles, wheelchair/couple,
// a customer preview, save draft / publish. The editor works on the draft if there is one,
// otherwise on a copy of the current layout that becomes a new draft on first save.
// The server checks everything; its 400 details are drawn on the offending seats.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Col,
  DatePicker,
  Divider,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd';
import type { Dayjs } from 'dayjs';
import * as api from '../api/generated/backoffice';
import type { ScreenLayout, ScreenLayoutDetail, ScreenLayoutPage } from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { SeatCanvas } from './SeatCanvas';
import type { Category } from './useCategories';
import type { Layout, SeatError, Tool } from './layoutModel';
import {
  applyTool,
  emptyLayout,
  errorsByCell,
  fromSeats,
  insertColumn,
  insertRow,
  MAX_GRID,
  MAX_SEATS,
  occupiedRows,
  parseKey,
  resize,
  rowLabelMap,
  setRowLabel,
  toRequest,
} from './layoutModel';

type EditTool = Tool | 'aisleCol' | 'aisleRow';

const TOOLS: { value: EditTool; label: string }[] = [
  { value: 'seat', label: 'Add seats' },
  { value: 'erase', label: 'Erase' },
  { value: 'paint', label: 'Paint category' },
  { value: 'normal', label: 'Normal' },
  { value: 'wheelchair', label: 'Wheelchair' },
  { value: 'companion', label: 'Companion' },
  { value: 'couple', label: 'Couple' },
  { value: 'aisleCol', label: 'Insert aisle column' },
  { value: 'aisleRow', label: 'Insert gap row' },
];

export function LayoutDesigner({
  screenId,
  categories,
  onPublished,
}: {
  screenId: number;
  categories: Category[];
  onPublished: () => void;
}) {
  const { message } = AntApp.useApp();
  const [versions, setVersions] = useState<ScreenLayout[]>([]);
  const [draft, setDraft] = useState<ScreenLayoutDetail | null>(null);
  const [layout, setLayout] = useState<Layout>(() => emptyLayout());
  const [dirty, setDirty] = useState(false);
  const [tool, setTool] = useState<EditTool>('seat');
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [errors, setErrors] = useState<Map<string, SeatError[]>>(new Map());
  const [otherErrors, setOtherErrors] = useState<string[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<ScreenLayoutDetail | null>(null);

  const colors = useMemo(() => new Map(categories.map((c) => [c.id, c.colorHex])), [categories]);
  const active = useMemo(() => categories.filter((c) => c.isActive), [categories]);
  useEffect(() => {
    if (categoryId === null && active[0]) setCategoryId(active[0].id);
  }, [active, categoryId]);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const page = (await api.listScreenLayouts(screenId, { pageSize: 100 })).data as ScreenLayoutPage;
      setVersions(page.items);
      const d = page.items.find((v) => v.status === 'DRAFT');
      const base = d ?? page.items.find((v) => v.isCurrent);
      const detail = base
        ? ((await api.getScreenLayout(screenId, base.id)).data as ScreenLayoutDetail)
        : null;
      setDraft(d ? detail : null);
      setLayout(detail ? fromSeats(detail.grid, detail.seats) : emptyLayout());
      setDirty(false);
      setErrors(new Map());
      setOtherErrors([]);
      setStale(false);
      setViewing(null);
    } catch (err) {
      void message.error(describeError(err));
    } finally {
      setBusy(false);
    }
  }, [screenId, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const change = (next: Layout) => {
    if (next === layout) return;
    setLayout(next);
    setDirty(true);
  };

  const onCells = (keys: string[]) => {
    if (tool === 'aisleCol') return keys[0] ? change(insertColumn(layout, parseKey(keys[0])[0])) : undefined;
    if (tool === 'aisleRow') return keys[0] ? change(insertRow(layout, parseKey(keys[0])[1])) : undefined;
    if (tool === 'seat' && layout.cells.size >= MAX_SEATS)
      void message.warning(`A layout holds at most ${MAX_SEATS} seats.`);
    change(applyTool(layout, tool, keys, categoryId));
  };

  const saveDraft = async () => {
    const { seats, order } = toRequest(layout);
    setBusy(true);
    try {
      const res = await api.saveScreenLayoutDraft(screenId, {
        rowVersion: draft?.rowVersion ?? null,
        grid: { rows: layout.rows, cols: layout.cols },
        seats,
      });
      const saved = res.data as ScreenLayoutDetail;
      setDraft(saved);
      setDirty(false);
      setErrors(new Map());
      setOtherErrors([]);
      void message.success(`Draft v${saved.version} saved (${saved.seatCount} seats)`);
      const page = (await api.listScreenLayouts(screenId, { pageSize: 100 })).data as ScreenLayoutPage;
      setVersions(page.items);
    } catch (err) {
      if (isStale(err)) setStale(true);
      else if (err instanceof ApiError && err.status === 400) {
        const byCell = errorsByCell(err.details, order);
        setErrors(byCell);
        const rest = (
          Array.isArray(err.details) ? (err.details as { path?: string; message?: string }[]) : []
        )
          .filter((d) => !/^body\.seats\.\d+\./.test(String(d.path)))
          .map((d) => `${String(d.path).replace(/^body\./, '')} ${String(d.message)}`);
        setOtherErrors(rest);
        if (!byCell.size && !rest.length) void message.error(describeError(err));
      } else void message.error(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  // Scope v2: a version applies from this cinema business date (blank = today, decided by the server).
  const [effectiveFrom, setEffectiveFrom] = useState<Dayjs | null>(null);

  const publish = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      await api.publishScreenLayoutDraft(screenId, {
        rowVersion: draft.rowVersion,
        ...(effectiveFrom ? { effectiveFrom: effectiveFrom.format('YYYY-MM-DD') } : {}),
      });
      setEffectiveFrom(null);
      void message.success(`Layout v${draft.version} published`);
      onPublished();
      await load();
    } catch (err) {
      if (isStale(err)) setStale(true);
      else void message.error(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      await api.discardScreenLayoutDraft(screenId, { rowVersion: draft.rowVersion });
      void message.success('Draft discarded');
      await load();
    } catch (err) {
      if (isStale(err)) setStale(true);
      else void message.error(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const view = async (id: number | null) => {
    if (id === null) return setViewing(null);
    try {
      setViewing((await api.getScreenLayout(screenId, id)).data as ScreenLayoutDetail);
    } catch (err) {
      void message.error(describeError(err));
    }
  };

  // Derived once per layout, not per render (R23): the canvas redraws only when its inputs change.
  const labels = useMemo(() => rowLabelMap(layout), [layout]);
  const req = useMemo(() => toRequest(layout), [layout]);
  const labelByCell = useMemo(() => new Map(req.order.map((k, i) => [k, req.seats[i]?.label ?? k])), [req]);
  const labelOf = (k: string) => labelByCell.get(k) ?? k;
  const hoverText = hover
    ? (errors
        .get(hover)
        ?.map((e) => `${labelOf(hover)} ${e.field}: ${e.message}`)
        .join('; ') ?? (layout.cells.has(hover) ? labelOf(hover) : ''))
    : '';
  const errorCells = useMemo(() => new Set(errors.keys()), [errors]);
  const lostOnResize = (rows: number, cols: number) =>
    [...layout.cells.keys()].filter((k) => {
      const [x, y] = parseKey(k);
      return x >= cols || y >= rows;
    }).length;
  const resizeTo = (rows: number, cols: number) => {
    const lost = lostOnResize(rows, cols);
    if (lost && !window.confirm(`${lost} seat(s) fall outside the new grid and will be removed.`)) return;
    change(resize(layout, rows, cols));
  };

  const shown = useMemo(() => (viewing ? fromSeats(viewing.grid, viewing.seats) : layout), [viewing, layout]);
  const usedCategories = useMemo(
    () => new Set([...shown.cells.values()].map((s) => s.seatCategoryId)),
    [shown],
  );
  const status = draft
    ? `Editing draft v${draft.version}${dirty ? ' (unsaved changes)' : ''}`
    : `New draft from ${versions.find((v) => v.isCurrent) ? 'the current layout' : 'scratch'}${dirty ? ' (unsaved)' : ''}`;

  return (
    <div>
      {stale && (
        <Alert
          type="warning"
          showIcon
          title={STALE_MESSAGE}
          action={<Button onClick={() => void load()}>Reload</Button>}
          style={{ marginBottom: 12 }}
        />
      )}
      <Space wrap style={{ marginBottom: 12 }}>
        <Typography.Text strong>{status}</Typography.Text>
        <Select
          aria-label="Version"
          style={{ width: 240 }}
          placeholder="View a version"
          allowClear
          value={viewing?.id}
          onChange={(v) => void view((v as number | undefined) ?? null)}
          options={versions.map((v) => ({
            value: v.id,
            label: `v${v.version} · ${v.status}${v.isCurrent ? ' · current' : ''}${
              v.effectiveFrom
                ? ` · from ${v.effectiveFrom}${v.effectiveTo ? ` to ${v.effectiveTo}` : ''}`
                : ''
            } · ${v.seatCount} seats`,
          }))}
        />
        <Switch checked={preview} onChange={setPreview} checkedChildren="Preview" unCheckedChildren="Edit" />
        <Button loading={busy} disabled={!dirty || viewing !== null} onClick={() => void saveDraft()}>
          Save draft
        </Button>
        <Popconfirm
          title="Publish this draft?"
          description={
            <Space direction="vertical">
              <span>Published layouts can't be changed. Shows on or after this date use it:</span>
              <DatePicker
                value={effectiveFrom}
                onChange={setEffectiveFrom}
                placeholder="Today"
                aria-label="Effective from"
              />
            </Space>
          }
          onConfirm={() => void publish()}
          disabled={!draft || dirty}
        >
          <Button type="primary" disabled={!draft || dirty || busy}>
            Publish
          </Button>
        </Popconfirm>
        <Popconfirm title="Discard the draft?" onConfirm={() => void discard()} disabled={!draft}>
          <Button danger disabled={!draft || busy}>
            Discard draft
          </Button>
        </Popconfirm>
      </Space>

      {viewing && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title={`Viewing v${viewing.version} (${viewing.status}), read-only. Clear the version to keep editing.`}
        />
      )}

      {!viewing && !preview && (
        <Space wrap style={{ marginBottom: 12 }} align="start">
          <Radio.Group
            size="small"
            optionType="button"
            value={tool}
            onChange={(e) => setTool(e.target.value as EditTool)}
            options={TOOLS}
          />
          <Select
            aria-label="Seat category"
            size="small"
            style={{ width: 200 }}
            value={categoryId ?? undefined}
            onChange={(v) => setCategoryId(v as number)}
            options={active.map((c) => ({
              value: c.id,
              label: (
                <Space size={6}>
                  <span style={{ display: 'inline-block', width: 10, height: 10, background: c.colorHex }} />
                  {c.name}
                </Space>
              ),
            }))}
          />
          <Select
            aria-label="Numbering"
            size="small"
            style={{ width: 170 }}
            value={layout.direction}
            onChange={(v) => change({ ...layout, direction: v as Layout['direction'] })}
            options={[
              { value: 'ltr', label: 'Numbers left → right' },
              { value: 'rtl', label: 'Numbers right → left' },
            ]}
          />
          <Space size={4}>
            Rows
            <InputNumber
              aria-label="Grid rows"
              size="small"
              min={1}
              max={MAX_GRID}
              value={layout.rows}
              onChange={(v) => v && resizeTo(v, layout.cols)}
            />
            Cols
            <InputNumber
              aria-label="Grid columns"
              size="small"
              min={1}
              max={MAX_GRID}
              value={layout.cols}
              onChange={(v) => v && resizeTo(layout.rows, v)}
            />
          </Space>
        </Space>
      )}

      {(errors.size > 0 || otherErrors.length > 0) && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title={`The server refused the layout: ${errors.size} seat(s) marked in red.`}
          description={
            <ul style={{ margin: 0, paddingLeft: 16 }}>
              {otherErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
              {[...errors]
                .slice(0, 10)
                .flatMap(([k, list]) =>
                  list.map((e) => (
                    <li key={`${k}-${e.field}-${e.message}`}>{`${labelOf(k)} ${e.field}: ${e.message}`}</li>
                  )),
                )}
            </ul>
          }
        />
      )}

      <Row gutter={16} wrap={false}>
        <Col flex="auto" style={{ overflow: 'auto', maxHeight: 720 }}>
          <SeatCanvas
            layout={shown}
            colors={colors}
            mode={preview || viewing ? 'preview' : 'edit'}
            errors={viewing ? undefined : errorCells}
            onCells={viewing ? undefined : onCells}
            onHover={setHover}
            showTiming
          />
          <div style={{ minHeight: 20, fontSize: 12 }} aria-live="polite">
            {hoverText}
          </div>
        </Col>
        {!viewing && !preview && (
          <Col flex="200px">
            <Divider titlePlacement="start" plain style={{ marginTop: 0 }}>
              Row labels
            </Divider>
            <div style={{ maxHeight: 640, overflow: 'auto' }}>
              {occupiedRows(layout).map((y) => (
                <Space key={y} size={4} style={{ marginBottom: 4 }}>
                  <span style={{ width: 48, display: 'inline-block', fontSize: 12 }}>Grid {y + 1}</span>
                  <Input
                    size="small"
                    aria-label={`Row label for grid row ${y + 1}`}
                    style={{ width: 80 }}
                    placeholder={labels.get(y)}
                    value={layout.rowLabels.get(y) ?? ''}
                    maxLength={3}
                    onChange={(e) => change(setRowLabel(layout, y, e.target.value))}
                  />
                </Space>
              ))}
            </div>
          </Col>
        )}
      </Row>

      <Space wrap style={{ marginTop: 8 }}>
        {categories
          .filter((c) => usedCategories.has(c.id) || c.isActive)
          .map((c) => (
            <Tag key={c.id} color={c.colorHex}>
              {c.name}
            </Tag>
          ))}
        <Typography.Text type="secondary">
          {shown.cells.size} / {MAX_SEATS} seats · ♿ wheelchair · C companion · ♥ couple
        </Typography.Text>
      </Space>
    </div>
  );
}
