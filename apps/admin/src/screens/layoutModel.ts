// Seat layout designer model: pure functions, no React. The editor keeps seats by grid cell.
// F2: a saved seat keeps its row and number, and so its label (row + number: the plate on the
// chair, the ticket, the seat rules), whatever is erased or added around it; a layout loaded and
// saved with no edits sends exactly what it read, gaps and right-to-left rows included. Only new
// seats are numbered automatically: the next free number in their row, in the numbering
// direction, never one already used. Rows without a label get the next free letter. `renumber`
// is the explicit "number everything again" action. The server validates the result; its 400
// details (body.seats.<i>.<field>) are mapped back to cells through the request's seat order.
import type { Seat, SeatType } from '../api/generated/backoffice';

export type Direction = 'ltr' | 'rtl';

export interface Cell {
  seatCategoryId: number;
  type: SeatType;
  /** editor-local pair id for couple seats; renumbered 1..n in the request */
  pair: number | null;
  /** the seat's number: saved or typed in; null = automatic (a new seat) */
  number: number | null;
  /**
   * the label this chair has in the version in use, carried along by every edit (N2); null = a new
   * chair, undefined = not known (a draft from an earlier session: the server doesn't store it)
   */
  was?: string | null;
}

export interface Layout {
  rows: number;
  cols: number;
  /** "x,y" → seat */
  cells: Map<string, Cell>;
  /** label per grid row (y): every saved row has its own; missing → automatic */
  rowLabels: Map<number, string>;
  direction: Direction;
}

export interface RequestSeat {
  row: string;
  number: number;
  label: string;
  x: number;
  y: number;
  seatCategoryId: number;
  type: SeatType;
  coupleGroup: number | null;
}

export const MAX_SEATS = 1000;
export const MAX_GRID = 100;
export const MAX_NUMBER = 999;

export const key = (x: number, y: number) => `${x},${y}`;
export const parseKey = (k: string): [number, number] => {
  const [x = 0, y = 0] = k.split(',').map(Number);
  return [x, y];
};

/** 0 → A, 25 → Z, 26 → AA … (rows are counted among rows that have seats). */
export function autoRowLabel(n: number): string {
  let s = '';
  let i = n;
  do {
    s = String.fromCharCode(65 + (i % 26)) + s;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return s;
}

export function emptyLayout(rows = 12, cols = 20): Layout {
  return { rows, cols, cells: new Map(), rowLabels: new Map(), direction: 'ltr' };
}

/** Grid rows (y) that hold at least one seat, top to bottom. */
export function occupiedRows(l: Layout): number[] {
  const ys = new Set<number>();
  for (const k of l.cells.keys()) ys.add(parseKey(k)[1]);
  return [...ys].sort((a, b) => a - b);
}

/** y → row label: custom labels win; the others are A, B, … in order, skipping used labels. */
export function rowLabelMap(l: Layout): Map<number, string> {
  const used = new Set(l.rowLabels.values());
  const out = new Map<number, string>();
  let n = 0;
  for (const y of occupiedRows(l)) {
    const custom = l.rowLabels.get(y);
    if (custom) {
      out.set(y, custom);
      continue;
    }
    let label = autoRowLabel(n++);
    while (used.has(label)) label = autoRowLabel(n++);
    out.set(y, label);
  }
  return out;
}

function seatsByRow(l: Layout): Map<number, number[]> {
  const byRow = new Map<number, number[]>();
  for (const k of l.cells.keys()) {
    const [x, y] = parseKey(k);
    const xs = byRow.get(y) ?? [];
    xs.push(x);
    byRow.set(y, xs);
  }
  return byRow;
}

/**
 * x → seat number for one row: kept numbers stay; each automatic seat takes the next number
 * after the seat before it (in the numbering direction) that no seat of the row uses.
 */
function rowNumbers(l: Layout, y: number, xs: number[]): Map<number, number> {
  const inOrder = [...xs].sort((a, b) => (l.direction === 'ltr' ? a - b : b - a));
  const used = new Set<number>();
  for (const x of inOrder) {
    const n = l.cells.get(key(x, y))!.number;
    if (n !== null) used.add(n);
  }
  const out = new Map<number, number>();
  let prev = 0;
  for (const x of inOrder) {
    let n = l.cells.get(key(x, y))!.number;
    if (n === null) {
      n = prev + 1;
      while (used.has(n)) n += 1;
      used.add(n);
    }
    out.set(x, n);
    prev = n;
  }
  return out;
}

/** The request body's seats, ordered by row then x; `order[i]` is the cell key of seats[i]. */
export function toRequest(l: Layout): { seats: RequestSeat[]; order: string[] } {
  const labels = rowLabelMap(l);
  const byRow = seatsByRow(l);
  const pairNo = new Map<number, number>();
  const seats: RequestSeat[] = [];
  const order: string[] = [];
  for (const y of [...byRow.keys()].sort((a, b) => a - b)) {
    const xs = byRow.get(y)!.sort((a, b) => a - b);
    const row = labels.get(y)!;
    const numbers = rowNumbers(l, y, xs);
    xs.forEach((x) => {
      const cell = l.cells.get(key(x, y))!;
      const number = numbers.get(x)!;
      let coupleGroup: number | null = null;
      if (cell.type === 'COUPLE' && cell.pair !== null) {
        if (!pairNo.has(cell.pair)) pairNo.set(cell.pair, pairNo.size + 1);
        coupleGroup = pairNo.get(cell.pair)!;
      }
      seats.push({
        row,
        number,
        label: `${row}${number}`,
        x,
        y,
        seatCategoryId: cell.seatCategoryId,
        type: cell.type,
        coupleGroup,
      });
      order.push(key(x, y));
    });
  }
  return { seats, order };
}

/** Cell key → the chair's label in the version in use; null when that isn't known for every seat. */
export type Origins = Map<string, string | null>;
export function origins(l: Layout): Origins | null {
  const out: Origins = new Map();
  for (const [k, c] of l.cells) {
    if (c.was === undefined) return null;
    out.set(k, c.was);
  }
  return out;
}

/** The version in use is where every chair comes from: its own labels. */
export const ownOrigins = (seats: Placed[]): Origins => new Map(seats.map((s) => [key(s.x, s.y), s.label]));

/** A saved layout's seats → editor state: every seat keeps its number and label, every row its label. */
export function fromSeats(
  grid: { rows: number; cols: number },
  seats: Seat[],
  from: Origins | null = null,
): Layout {
  const l = emptyLayout(grid.rows, grid.cols);
  for (const s of seats)
    l.cells.set(key(s.x, s.y), {
      ...(from ? { was: from.get(key(s.x, s.y)) ?? null } : {}),
      seatCategoryId: s.seatCategoryId,
      type: s.type,
      pair: s.type === 'COUPLE' ? s.coupleGroup : null,
      number: s.number,
    });
  // Direction: the first row with 2+ seats tells whether numbers grow with x.
  const byRow = new Map<number, Seat[]>();
  for (const s of seats) byRow.set(s.y, [...(byRow.get(s.y) ?? []), s]);
  for (const list of byRow.values())
    if (list.length > 1) {
      const sorted = [...list].sort((a, b) => a.x - b.x);
      l.direction = sorted[0]!.number > sorted[sorted.length - 1]!.number ? 'rtl' : 'ltr';
      break;
    }
  for (const [y, list] of byRow) if (list[0]) l.rowLabels.set(y, list[0].row);
  return l;
}

/** Explicit "Renumber": every row lettered A, B, … again and every seat numbered 1..n again. */
export function renumber(l: Layout): Layout {
  const next = clone(l);
  next.rowLabels = new Map();
  next.cells = new Map([...l.cells].map(([k, c]) => [k, { ...c, number: null }]));
  return next;
}

/** The seat number field: a whole number ≥ 1 not used by another seat of the row; null = automatic. */
export function setSeatNumber(l: Layout, k: string, n: number | null): Layout | { error: string } {
  const cur = l.cells.get(k);
  if (!cur) return l;
  if (n !== null && (!Number.isInteger(n) || n < 1 || n > MAX_NUMBER))
    return { error: `Use a whole number from 1 to ${MAX_NUMBER}.` };
  // The number it already shows can always be kept (an automatic seat pinned as it is).
  const { seats, order } = toRequest(l);
  if (n !== null && seats[order.indexOf(k)]?.number !== n) {
    const [, y] = parseKey(k);
    const clash = toRequest({ ...l, cells: new Map([...l.cells].filter(([ok]) => ok !== k)) }).seats.find(
      (s) => s.y === y && s.number === n,
    );
    if (clash) return { error: `${clash.label} already has number ${n} in this row.` };
  }
  if (cur.number === n) return l;
  const next = clone(l);
  next.cells.set(k, { ...cur, number: n });
  return next;
}

export interface LabelChange {
  x: number;
  y: number;
  /** the label this chair had; null = a new chair took a label another chair had */
  from: string | null;
  to: string;
}

/**
 * Lines up two lists of n and m grid lines (rows or columns) in order, so the pairs share the most
 * seats: `same(i, j)` = seats in both. Among equal answers the one that moves lines least wins.
 * Returns old line → new line.
 */
function alignLines(n: number, m: number, same: (i: number, j: number) => number): Map<number, number> {
  const SHARED = 100_000; // one shared seat outweighs every possible shift (100 lines × 100)
  const best = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const paired = (i: number, j: number) => {
    const shared = same(i, j);
    return shared ? best[i + 1]![j + 1]! + shared * SHARED - Math.abs(i - j) : -1;
  };
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, paired(i, j));
  const out = new Map<number, number>();
  for (let i = 0, j = 0; i < n && j < m;) {
    if (best[i]![j] === paired(i, j)) out.set(i++, j++);
    else if (best[i]![j] === best[i + 1]![j]) i++;
    else j++;
  }
  return out;
}

type Placed = Pick<Seat, 'x' | 'y' | 'label'>;

/** Exact: every chair carries the label it had (N2). Labels that now name another chair. */
export function labelChangesFrom(from: Origins, before: Placed[], after: Placed[]): LabelChange[] {
  return listChanges(before, after, (s) => from.get(key(s.x, s.y)) ?? null);
}

function listChanges(before: Placed[], after: Placed[], was: (s: Placed) => string | null): LabelChange[] {
  const taken = new Set(before.map((s) => s.label));
  return after
    .map((s) => ({ x: s.x, y: s.y, from: was(s), to: s.label }))
    .filter((c) => (c.from === null ? taken.has(c.to) : c.from !== c.to))
    .sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * An estimate, only for a draft edited in an earlier session, whose seats' old labels aren't known.
 * A chair is followed by its place in the hall: aisles and gap rows inserted between the versions are lined up first, by where
 * the seats are and never by label, so an inserted aisle alone changes nothing. When the grids can
 * be lined up two ways (a full row added to a full hall) it can list too much or miss changes, so
 * the screen says it is an estimate.
 */
export function guessLabelChanges(before: Placed[], after: Placed[]): LabelChange[] {
  const lines = (seats: Placed[], line: 'x' | 'y', across: (s: Placed) => number | undefined) => {
    const out: Set<number>[] = [];
    for (const s of seats) {
      const at = across(s);
      while (out.length <= s[line]) out.push(new Set());
      if (at !== undefined) out[s[line]]!.add(at);
    }
    return out;
  };
  const align = (a: Set<number>[], b: Set<number>[]) =>
    alignLines(a.length, b.length, (i, j) => {
      let n = 0;
      for (const v of a[i]!) if (b[j]!.has(v)) n++;
      return n;
    });
  const rowOf = align(
    lines(before, 'y', (s) => s.x),
    lines(after, 'y', (s) => s.x),
  );
  const colOf = align(
    lines(before, 'x', (s) => rowOf.get(s.y)),
    lines(after, 'x', (s) => s.y),
  );
  const was = new Map<string, string>();
  for (const s of before) {
    const x = colOf.get(s.x);
    const y = rowOf.get(s.y);
    if (x !== undefined && y !== undefined) was.set(key(x, y), s.label);
  }
  return listChanges(before, after, (s) => was.get(key(s.x, s.y)) ?? null);
}

/** A typed whole number from 1 to max; null for an empty field; an error message otherwise. */
export function parseWhole(text: string, max: number): { value: number | null } | { error: string } {
  const t = text.trim();
  if (t === '') return { value: null };
  const n = /^\d{1,9}$/.test(t) ? Number(t) : 0;
  return n >= 1 && n <= max ? { value: n } : { error: `Use a whole number from 1 to ${max}.` };
}

const clone = (l: Layout): Layout => ({ ...l, cells: new Map(l.cells), rowLabels: new Map(l.rowLabels) });

/** Breaks the couple pair of the seat at k (its partner goes back to NORMAL). */
function unpair(cells: Map<string, Cell>, k: string) {
  const c = cells.get(k);
  if (!c || c.pair === null) return;
  for (const [ok, other] of cells)
    if (ok !== k && other.pair === c.pair) cells.set(ok, { ...other, type: 'NORMAL', pair: null });
  cells.set(k, { ...c, type: c.type === 'COUPLE' ? 'NORMAL' : c.type, pair: null });
}

export type Tool = 'seat' | 'erase' | 'paint' | 'wheelchair' | 'companion' | 'normal' | 'couple';

/**
 * Applies a tool to a set of cells (one click or a dragged rectangle). Returns the same object
 * when nothing changed so React can skip the render.
 */
export function applyTool(l: Layout, tool: Tool, keys: string[], categoryId: number | null): Layout {
  const next = clone(l);
  let changed = false;
  for (const k of keys) {
    const [x, y] = parseKey(k);
    if (x < 0 || y < 0 || x >= l.cols || y >= l.rows) continue;
    const cur = next.cells.get(k);
    if (tool === 'seat') {
      if (cur || categoryId === null || next.cells.size >= MAX_SEATS) continue;
      next.cells.set(k, {
        seatCategoryId: categoryId,
        type: 'NORMAL',
        pair: null,
        number: null,
        was: null,
      });
      changed = true;
    } else if (!cur) {
      continue;
    } else if (tool === 'erase') {
      unpair(next.cells, k);
      next.cells.delete(k);
      changed = true;
    } else if (tool === 'paint') {
      if (categoryId === null || cur.seatCategoryId === categoryId) continue;
      next.cells.set(k, { ...cur, seatCategoryId: categoryId });
      // A couple is sold as one: its partner takes the same category.
      if (cur.pair !== null)
        for (const [ok, other] of next.cells)
          if (ok !== k && other.pair === cur.pair)
            next.cells.set(ok, { ...other, seatCategoryId: categoryId });
      changed = true;
    } else if (tool === 'wheelchair' || tool === 'companion' || tool === 'normal') {
      const type: SeatType =
        tool === 'wheelchair' ? 'WHEELCHAIR' : tool === 'companion' ? 'COMPANION' : 'NORMAL';
      if (cur.type === type) continue;
      unpair(next.cells, k);
      next.cells.set(k, { ...next.cells.get(k)!, type });
      changed = true;
    }
  }
  if (tool === 'couple') return pairSeats(l, keys);
  return changed ? next : l;
}

/** Couple tool: each seat in `keys` is paired with its right-hand neighbour (left to right). */
export function pairSeats(l: Layout, keys: string[]): Layout {
  const next = clone(l);
  const done = new Set<string>();
  let maxPair = 0;
  for (const c of next.cells.values()) if (c.pair !== null) maxPair = Math.max(maxPair, c.pair);
  const sorted = [...keys].sort((a, b) => {
    const [ax, ay] = parseKey(a);
    const [bx, by] = parseKey(b);
    return ay - by || ax - bx;
  });
  let changed = false;
  for (const k of sorted) {
    if (done.has(k)) continue;
    const [x, y] = parseKey(k);
    const right = key(x + 1, y);
    if (!next.cells.has(k) || !next.cells.has(right)) continue;
    unpair(next.cells, k);
    unpair(next.cells, right);
    maxPair += 1;
    next.cells.set(k, { ...next.cells.get(k)!, type: 'COUPLE', pair: maxPair });
    // Both seats of a couple share the left seat's category.
    const category = next.cells.get(k)!.seatCategoryId;
    next.cells.set(right, {
      ...next.cells.get(right)!,
      type: 'COUPLE',
      pair: maxPair,
      seatCategoryId: category,
    });
    done.add(k).add(right);
    changed = true;
  }
  return changed ? next : l;
}

/** Cells in the rectangle between two corners (inclusive). */
export function rect(a: [number, number], b: [number, number]): string[] {
  const out: string[] = [];
  for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++)
    for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) out.push(key(x, y));
  return out;
}

/** Resize the grid; seats that fall outside are dropped (the caller confirms first). */
export function resize(l: Layout, rows: number, cols: number): Layout {
  const next = clone(l);
  next.rows = Math.max(1, Math.min(MAX_GRID, rows));
  next.cols = Math.max(1, Math.min(MAX_GRID, cols));
  for (const k of [...next.cells.keys()]) {
    const [x, y] = parseKey(k);
    if (x >= next.cols || y >= next.rows) {
      unpair(next.cells, k);
      next.cells.delete(k);
    }
  }
  for (const y of [...next.rowLabels.keys()]) if (y >= next.rows) next.rowLabels.delete(y);
  return next;
}

/** Insert an empty column (aisle) at x: seats at x and right of it move one to the right. */
export function insertColumn(l: Layout, at: number): Layout {
  if (l.cols >= MAX_GRID) return l;
  const next = clone(l);
  next.cols += 1;
  // A couple is two adjacent seats sold as one: an aisle between them breaks the pair (A90).
  const cells = new Map(l.cells);
  for (const [k, c] of l.cells) {
    const [x, y] = parseKey(k);
    const right = cells.get(key(x + 1, y));
    if (x === at - 1 && c.type === 'COUPLE' && c.pair !== null && right?.pair === c.pair) unpair(cells, k);
  }
  next.cells = new Map(
    [...cells].map(([k, c]) => {
      const [x, y] = parseKey(k);
      return [key(x >= at ? x + 1 : x, y), c];
    }),
  );
  return next;
}

/** Insert an empty grid row (cross aisle) at y: rows at y and below move down. */
export function insertRow(l: Layout, at: number): Layout {
  if (l.rows >= MAX_GRID) return l;
  const next = clone(l);
  next.rows += 1;
  next.cells = new Map(
    [...l.cells].map(([k, c]) => {
      const [x, y] = parseKey(k);
      return [key(x, y >= at ? y + 1 : y), c];
    }),
  );
  next.rowLabels = new Map([...l.rowLabels].map(([y, v]) => [y >= at ? y + 1 : y, v]));
  return next;
}

export function setRowLabel(l: Layout, y: number, label: string | null): Layout {
  const next = clone(l);
  const v = (label ?? '').trim().toUpperCase();
  if (v) next.rowLabels.set(y, v);
  else next.rowLabels.delete(y);
  return next;
}

export interface SeatError {
  field: string;
  message: string;
}

/** 400 details → errors per cell key, through the request's seat order. */
export function errorsByCell(details: unknown, order: string[]): Map<string, SeatError[]> {
  const out = new Map<string, SeatError[]>();
  if (!Array.isArray(details)) return out;
  for (const d of details as { path?: unknown; message?: unknown }[]) {
    const m = typeof d?.path === 'string' ? /^body\.seats\.(\d+)\.(\w+)$/.exec(d.path) : null;
    if (!m) continue;
    const k = order[Number(m[1])];
    if (!k) continue;
    const list = out.get(k) ?? [];
    list.push({ field: m[2] ?? '', message: typeof d.message === 'string' ? d.message : 'Invalid value' });
    out.set(k, list);
  }
  return out;
}
