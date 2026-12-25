// Seat layout designer (docs/frontend.md, mockup ScreenCategory_Layout): grid editor with
// click/drag tools, row labels, numbering direction, category paint, aisles, wheelchair/couple,
// a customer preview, save draft / publish. The editor works on the draft if there is one,
// otherwise on a copy of the current layout that becomes a new draft on first save.
// The server checks everything; its 400 details are drawn on the offending seats.
// F2: saved seats keep their labels (layoutModel.ts). "Seat number" sets one seat's number,
// "Renumber" numbers everything again, and Publish lists the seats whose label changes at the
// same position compared with the version in use.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Col,
  ConfigProvider,
  DatePicker,
  Divider,
  Input,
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
import type { Seat, ScreenLayout, ScreenLayoutDetail, ScreenLayoutPage } from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useAfterSave } from '../lib/afterSave';
import { useUnsaved } from '../lib/unsaved';
import { conflictText, MovedSeatsDialog, movedSeatsOf } from './MovedSeats';
import type { MovedSeat } from './MovedSeats';
import { SeatCanvas } from './SeatCanvas';
import type { Category } from './useCategories';
import type { Layout, Origins, SeatError, Tool } from './layoutModel';
import {
  applyTool,
  emptyLayout,
  errorsByCell,
  fromSeats,
  insertColumn,
  insertRow,
  guessLabelChanges,
  labelChangesFrom,
  origins,
  ownOrigins,
  parseWhole,
  MAX_GRID,
  MAX_NUMBER,
  MAX_SEATS,
  occupiedRows,
  parseKey,
  renumber,
  resize,
  rowLabelMap,
  setRowLabel,
  setSeatNumber,
  toRequest,
} from './layoutModel';

type EditTool = Tool | 'aisleCol' | 'aisleRow' | 'number';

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
  { value: 'number', label: 'Seat number' },
];

/** Steps the Undo button goes back. */
const MAX_UNDO = 50;

/** At most this many changed labels are listed before publishing; the rest are counted. */
const LISTED_CHANGES = 20;

const emptyCell = (k: string) => {
  const [x, y] = parseKey(k);
  return `Grid row ${y + 1}, column ${x + 1}: empty`;
};

const SCREEN_CHANGED =
  'The layout change also updated this screen. Save nothing else here before reloading; the reload drops unsaved edits.';

/**
 * A number taken when the field is left (or Enter), not at every digit typed: "15" is never "1"
 * first. A text field, not InputNumber: that one quietly turns 1000 into 100 (N3). What isn't a
 * whole number in range is refused with a message and the old value comes back.
 */
function CommitNumber(p: {
  label: string;
  value: number | null;
  max: number;
  placeholder?: string;
  disabled?: boolean;
  /** an empty field is a value (automatic); otherwise it is refused */
  allowEmpty?: boolean;
  /** returns false to refuse */
  onCommit: (v: number | null) => boolean;
  onInvalid: (error: string) => void;
}) {
  const shown = p.value === null ? '' : String(p.value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    if (text.trim() === shown) return setText(shown);
    const parsed = parseWhole(text, p.max);
    if ('error' in parsed || (parsed.value === null && !p.allowEmpty)) {
      p.onInvalid('error' in parsed ? parsed.error : `Use a whole number from 1 to ${p.max}.`);
      setText(shown);
    } else if (parsed.value === p.value || !p.onCommit(parsed.value)) setText(shown);
  };
  return (
    <Input
      aria-label={p.label}
      size="small"
      inputMode="numeric"
      style={{ width: 90 }}
      placeholder={p.placeholder}
      {...(p.disabled === undefined ? {} : { disabled: p.disabled })}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onPressEnter={commit}
    />
  );
}

export function LayoutDesigner({
  screenId,
  categories,
  canEdit,
  onScreenChanged,
}: {
  screenId: number;
  categories: Category[];
  canEdit: boolean;
  /** the screen itself changed (capacity); true when the page reloads everything, this tab too */
  onScreenChanged: (message: string) => boolean;
}) {
  const { message } = AntApp.useApp();
  const afterSave = useAfterSave();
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
  // Nothing can be drawn before the server's layout is here: a save would replace it.
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const unsaved = useUnsaved();
  const [viewing, setViewing] = useState<ScreenLayoutDetail | null>(null);
  // F2: the seats of the version in use, to list label changes before publishing a draft.
  const [inUse, setInUse] = useState<Seat[]>([]);
  // N2: the saved draft's seats with the label each chair had; null = not known, only estimated.
  const [draftOrigins, setDraftOrigins] = useState<Origins | null>(null);
  const [past, setPast] = useState<Layout[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [numberError, setNumberError] = useState<string | null>(null);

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
      const current = page.items.find((v) => v.isCurrent);
      const base = d ?? current;
      const detail = base
        ? ((await api.getScreenLayout(screenId, base.id)).data as ScreenLayoutDetail)
        : null;
      const currentDetail =
        current && d
          ? ((await api.getScreenLayout(screenId, current.id)).data as ScreenLayoutDetail)
          : detail;
      setInUse(currentDetail && current ? currentDetail.seats : []);
      setSelected(null);
      setNumberError(null);
      setDraft(d ? detail : null);
      // Editing the version in use (or nothing): every chair's old label is known. A draft from an
      // earlier session has lost them, and its list of changes is an estimate (N2).
      setLayout(
        detail ? fromSeats(detail.grid, detail.seats, d ? null : ownOrigins(detail.seats)) : emptyLayout(),
      );
      setDraftOrigins(null);
      setPast([]);
      setDirty(false);
      unsaved.clear();
      setErrors(new Map());
      setOtherErrors([]);
      setStale(false);
      setViewing(null);
      setLoaded(true);
      setLoadError(null);
    } catch (err) {
      setLoaded(false);
      setLoadError(err);
    } finally {
      setBusy(false);
    }
  }, [screenId, unsaved]);

  useEffect(() => {
    void load();
  }, [load]);

  /** The server's marks are per cell: keep one only where the very same seat is still there. */
  const keepErrors = (next: Layout) =>
    setErrors((old) => new Map([...old].filter(([k]) => next.cells.get(k) === layout.cells.get(k))));

  const change = (next: Layout) => {
    if (next === layout) return;
    keepErrors(next);
    setPast((p) => [...p.slice(1 - MAX_UNDO), layout]);
    setLayout(next);
    setDirty(true);
    unsaved.mark();
  };

  /** One step back; an erased seat returns with its own number and label (N12). */
  const undo = () => {
    const last = past[past.length - 1];
    if (!last) return;
    setPast(past.slice(0, -1));
    keepErrors(last);
    setLayout(last);
    if (selected && !last.cells.has(selected)) setSelected(null);
    setNumberError(null);
    setDirty(true);
    unsaved.mark();
  };

  const onCells = (keys: string[]) => {
    if (tool === 'number') {
      const k = keys.find((x) => layout.cells.has(x)) ?? null;
      setSelected(k);
      setNumberError(null);
      return;
    }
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
      // The saved labels are now the seats' own (the server may have kept or normalised them).
      // Each chair's old label and the chosen numbering direction stay with the editor.
      const from = origins(layout);
      setLayout({ ...fromSeats(saved.grid, saved.seats, from), direction: layout.direction });
      setDraftOrigins(from);
      setPast([]);
      setDirty(false);
      unsaved.clear();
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

  // D92: blocked seats that are at another place in the draft; staff check them before it is published.
  const [moved, setMoved] = useState<MovedSeat[] | null>(null);

  const publish = async (confirmed?: MovedSeat[]) => {
    if (!draft) return;
    setBusy(true);
    try {
      await api.publishScreenLayoutDraft(screenId, {
        rowVersion: draft.rowVersion,
        ...(effectiveFrom ? { effectiveFrom: effectiveFrom.format('YYYY-MM-DD') } : {}),
        ...(confirmed ? { confirmMovedBlocks: confirmed.map((s) => s.label) } : {}),
      });
      setMoved(null);
      setEffectiveFrom(null);
      void message.success(`Layout v${draft.version} published`);
      void afterSave('screens', 'seat-blocks');
      if (!onScreenChanged(SCREEN_CHANGED)) await load();
    } catch (err) {
      const list = movedSeatsOf(err);
      setMoved(list);
      if (list) return;
      if (isStale(err)) setStale(true);
      else void message.error(conflictText(err));
    } finally {
      setBusy(false);
    }
  };

  // The latest version, while it hasn't started: it can become a draft again (D87).
  const scheduled = versions.find((v) => v.isCurrent && v.usage === 'SCHEDULED');
  const takeBack = async (v: ScreenLayout) => {
    setBusy(true);
    try {
      await api.unscheduleScreenLayout(screenId, v.id, { rowVersion: v.rowVersion });
      void message.success(`Layout v${v.version} is a draft again`);
      // The edits here are dropped, as the question said: the page need not ask about them.
      unsaved.clear();
      void afterSave('screens', 'seat-blocks');
      if (!onScreenChanged(SCREEN_CHANGED)) await load();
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
        .join('; ') ?? (layout.cells.has(hover) ? labelOf(hover) : emptyCell(hover)))
    : '';
  const errorCells = useMemo(() => new Set(errors.keys()), [errors]);
  const changed = useMemo(() => {
    if (!draft) return [];
    return draftOrigins
      ? labelChangesFrom(draftOrigins, inUse, draft.seats)
      : guessLabelChanges(inUse, draft.seats);
  }, [inUse, draft, draftOrigins]);
  const setNumber = (n: number | null) => {
    if (!selected) return false;
    const next = setSeatNumber(layout, selected, n);
    if ('error' in next) {
      setNumberError(next.error);
      return false;
    }
    setNumberError(null);
    change(next);
    return true;
  };
  const selectedSeat = selected ? req.seats[req.order.indexOf(selected)] : undefined;
  const lostOnResize = (rows: number, cols: number) =>
    [...layout.cells.keys()].filter((k) => {
      const [x, y] = parseKey(k);
      return x >= cols || y >= rows;
    }).length;
  const resizeTo = (rows: number, cols: number) => {
    const lost = lostOnResize(rows, cols);
    if (lost && !window.confirm(`${lost} seat(s) fall outside the new grid and will be removed.`))
      return false;
    change(resize(layout, rows, cols));
    return true;
  };

  const shown = useMemo(() => (viewing ? fromSeats(viewing.grid, viewing.seats) : layout), [viewing, layout]);
  const usedCategories = useMemo(
    () => new Set([...shown.cells.values()].map((s) => s.seatCategoryId)),
    [shown],
  );
  const status = draft
    ? `Editing draft v${draft.version}${dirty ? ' (unsaved changes)' : ''}`
    : `New draft from ${versions.find((v) => v.isCurrent) ? 'the current layout' : 'scratch'}${dirty ? ' (unsaved)' : ''}`;

  const locked = busy || !loaded || !canEdit;

  if (loadError)
    return (
      <Alert
        type="error"
        showIcon
        title={describeError(loadError)}
        action={<Button onClick={() => void load()}>Try again</Button>}
      />
    );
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
      {moved && (
        <MovedSeatsDialog
          seats={moved}
          busy={busy}
          onConfirm={() => void publish(moved)}
          onClose={() => setMoved(null)}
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
        {canEdit && (
          <>
            <Button loading={busy} disabled={!dirty || viewing !== null} onClick={() => void saveDraft()}>
              Save draft
            </Button>
            <Popconfirm
              title="Publish this draft?"
              description={
                <Space orientation="vertical">
                  {!draftOrigins && inUse.length > 0 && (
                    <span role="note">
                      This draft was edited in an earlier session, so the list of changed labels is an
                      estimate and can miss some. Check the labels against the chairs.
                    </span>
                  )}
                  {changed.length > 0 && (
                    <div role="alert" aria-label="Seat labels that change">
                      <Typography.Text type="warning">
                        {changed.length} seat label(s) now name another chair (plates, tickets and seat rules
                        follow the label):
                      </Typography.Text>
                      <ul style={{ margin: '4px 0', paddingLeft: 16, maxHeight: 160, overflow: 'auto' }}>
                        {changed.slice(0, LISTED_CHANGES).map((c) => (
                          <li key={`${c.x},${c.y}`}>
                            {c.from ? `${c.from} → ${c.to}` : `${c.to} is a different chair`}
                          </li>
                        ))}
                        {changed.length > LISTED_CHANGES && (
                          <li>{`and ${changed.length - LISTED_CHANGES} more`}</li>
                        )}
                      </ul>
                    </div>
                  )}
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
            {scheduled && !draft && (
              <Popconfirm
                title={`Take back v${scheduled.version}?`}
                description={`It starts on ${scheduled.effectiveFrom}. It becomes a draft again, and the version before it stays in use.${
                  dirty ? ' Your unsaved changes here are dropped.' : ''
                }`}
                onConfirm={() => void takeBack(scheduled)}
              >
                <Button disabled={busy}>Take back v{scheduled.version}</Button>
              </Popconfirm>
            )}
          </>
        )}
      </Space>

      {viewing && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title={`Viewing v${viewing.version} (${viewing.status}), read-only. Clear the version to keep editing.`}
        />
      )}

      {!viewing && !preview && canEdit && (
        <ConfigProvider componentDisabled={locked}>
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
                    <span
                      style={{ display: 'inline-block', width: 10, height: 10, background: c.colorHex }}
                    />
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
            <Popconfirm
              title="Renumber every seat?"
              description="Rows are lettered A, B, … from the top and seats numbered 1, 2, … in the numbering direction. Labels on the chairs may no longer match."
              onConfirm={() => change(renumber(layout))}
            >
              <Button size="small">Renumber</Button>
            </Popconfirm>
            <Button size="small" disabled={!past.length || undefined} onClick={undo}>
              Undo
            </Button>
            <Space size={4}>
              Rows
              <CommitNumber
                label="Grid rows"
                value={layout.rows}
                max={MAX_GRID}
                onCommit={(v) => v !== null && resizeTo(v, layout.cols)}
                onInvalid={(e) => void message.error(`Grid rows: ${e}`)}
              />
              Cols
              <CommitNumber
                label="Grid columns"
                value={layout.cols}
                max={MAX_GRID}
                onCommit={(v) => v !== null && resizeTo(layout.rows, v)}
                onInvalid={(e) => void message.error(`Grid columns: ${e}`)}
              />
            </Space>
          </Space>
        </ConfigProvider>
      )}

      {(errors.size > 0 || otherErrors.length > 0) && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title={`The server refused the last save${errors.size ? `: ${errors.size} seat(s) marked in red` : ''}.`}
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
            onCells={viewing || locked ? undefined : onCells}
            onHover={setHover}
            showTiming
          />
          <div style={{ minHeight: 20, fontSize: 12 }} aria-live="polite">
            {hoverText}
          </div>
        </Col>
        {!viewing && !preview && canEdit && (
          <Col flex="200px">
            {tool === 'number' && (
              <>
                <Divider titlePlacement="start" plain style={{ marginTop: 0 }}>
                  Seat number
                </Divider>
                {selectedSeat ? (
                  <Space orientation="vertical" size={4} style={{ marginBottom: 12 }}>
                    <Typography.Text>{`Seat ${selectedSeat.label}`}</Typography.Text>
                    <CommitNumber
                      key={selected}
                      label="Seat number"
                      max={MAX_NUMBER}
                      disabled={locked}
                      placeholder="automatic"
                      value={layout.cells.get(selected!)?.number ?? null}
                      allowEmpty
                      onCommit={setNumber}
                      onInvalid={setNumberError}
                    />
                    {numberError && (
                      <Typography.Text type="danger" role="alert">
                        {numberError}
                      </Typography.Text>
                    )}
                  </Space>
                ) : (
                  <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
                    Click a seat to set its number. Empty = automatic.
                  </Typography.Paragraph>
                )}
              </>
            )}
            <Divider titlePlacement="start" plain style={{ marginTop: 0 }}>
              Row labels
            </Divider>
            <div style={{ maxHeight: 640, overflow: 'auto' }}>
              {occupiedRows(layout).map((y) => (
                <Space key={y} size={4} style={{ marginBottom: 4 }}>
                  <span style={{ width: 48, display: 'inline-block', fontSize: 12 }}>Grid {y + 1}</span>
                  <Input
                    size="small"
                    disabled={locked}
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
