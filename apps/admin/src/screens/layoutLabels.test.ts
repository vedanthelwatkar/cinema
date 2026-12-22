// F2: editing a layout never renames the physical seats that stay; only new seats are numbered.
import { describe, expect, test } from 'vitest';
import type { Seat } from '../api/generated/backoffice';
import type { Layout } from './layoutModel';
import {
  applyTool,
  fromSeats,
  insertColumn,
  insertRow,
  key,
  labelChanges,
  renumber,
  setRowLabel,
  setSeatNumber,
  toRequest,
} from './layoutModel';

let id = 0;
const seat = (row: string, number: number, x: number, y: number, over: Partial<Seat> = {}): Seat => ({
  id: ++id,
  row,
  number,
  label: `${row}${number}`,
  x,
  y,
  seatCategoryId: 1,
  type: 'NORMAL',
  coupleGroup: null,
  ...over,
});
const row = (r: string, y: number, numbers: number[]) => numbers.map((n, x) => seat(r, n, x, y));
const grid = { rows: 6, cols: 12 };
const labels = (l: Layout) => toRequest(l).seats.map((s) => s.label);
const sent = (seats: Seat[]) => seats.map(({ id: _id, ...s }) => s);
const ok = (r: Layout | { error: string }): Layout => {
  if ('error' in r) throw new Error(r.error);
  return r;
};

describe('load and save with no edit changes nothing', () => {
  test.each([
    ['gaps in a row', row('A', 0, [1, 2, 5])],
    ['right to left', row('A', 0, [4, 3, 2, 1])],
    ['right to left with gaps', row('A', 0, [9, 7, 2])],
    ['mixed directions', [...row('A', 0, [1, 2, 3]), ...row('B', 1, [3, 2, 1])]],
    ['odd then even', row('A', 0, [1, 3, 5, 6, 4, 2])],
    ['missing and unordered row letters', [...row('C', 0, [1, 2]), ...row('A', 2, [1]), ...row('K', 3, [1])]],
  ])('%s', (_name, seats) => {
    expect(toRequest(fromSeats(grid, seats)).seats).toEqual(sent(seats));
  });
});

test('erasing a seat leaves the others as they are', () => {
  const l = fromSeats(grid, row('A', 0, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  expect(labels(applyTool(l, 'erase', [key(2, 0)], null))).toEqual([
    'A1',
    'A2',
    'A4',
    'A5',
    'A6',
    'A7',
    'A8',
    'A9',
    'A10',
  ]);
});

test('erasing a row leaves the rows below as they are', () => {
  const l = fromSeats(grid, [...row('A', 0, [1]), ...row('B', 1, [1]), ...row('C', 2, [1])]);
  expect(labels(applyTool(l, 'erase', [key(0, 1)], null))).toEqual(['A1', 'C1']);
});

test('aisles move seats without renaming them', () => {
  const l = fromSeats(grid, [...row('A', 0, [1, 2, 5]), ...row('B', 1, [1, 2])]);
  expect(labels(insertRow(insertColumn(l, 1), 1))).toEqual(['A1', 'A2', 'A5', 'B1', 'B2']);
});

test('new seats take free numbers and new rows free letters, never one in use', () => {
  let l = fromSeats(grid, [seat('A', 1, 0, 0), seat('A', 2, 2, 0), seat('A', 5, 3, 0), seat('B', 1, 0, 1)]);
  l = applyTool(l, 'seat', [key(1, 0), key(4, 0), key(0, 2)], 1);
  expect(labels(l)).toEqual(['A1', 'A3', 'A2', 'A5', 'A6', 'B1', 'C1']);
  const all = labels(l);
  expect(new Set(all).size).toBe(all.length);
});

test('a new seat in a right-to-left row continues from the right', () => {
  const l = fromSeats(grid, [seat('A', 2, 1, 0), seat('A', 1, 2, 0)]);
  expect(labels(applyTool(l, 'seat', [key(0, 0)], 1))).toEqual(['A3', 'A2', 'A1']);
});

test('seat number field: sets one seat, refuses a number the row uses, empty = automatic', () => {
  const l = fromSeats(grid, row('A', 0, [1, 2, 3]));
  expect(labels(ok(setSeatNumber(l, key(2, 0), 9)))).toEqual(['A1', 'A2', 'A9']);
  expect(setSeatNumber(l, key(2, 0), 2)).toEqual({ error: 'A2 already has number 2 in this row.' });
  expect(setSeatNumber(l, key(2, 0), 0)).toHaveProperty('error');
  expect(labels(ok(setSeatNumber(ok(setSeatNumber(l, key(2, 0), 9)), key(2, 0), null)))).toEqual([
    'A1',
    'A2',
    'A3',
  ]);
});

test('relabelling a row renames its seats; Renumber starts over', () => {
  const l = fromSeats(grid, [...row('A', 0, [1, 2, 5]), ...row('D', 1, [7])]);
  expect(labels(setRowLabel(l, 0, 'Z'))).toEqual(['Z1', 'Z2', 'Z5', 'D7']);
  expect(labels(renumber(l))).toEqual(['A1', 'A2', 'A3', 'B1']);
  expect(labels(renumber({ ...l, direction: 'rtl' }))).toEqual(['A3', 'A2', 'A1', 'B1']);
});

test('labelChanges lists seats whose label differs at the same position; added and removed are not changes', () => {
  const before = row('A', 0, [1, 2, 5]);
  const after = [seat('A', 1, 0, 0), seat('A', 3, 1, 0), seat('B', 1, 0, 1)];
  expect(labelChanges(before, after)).toEqual([{ x: 1, y: 0, from: 'A2', to: 'A3' }]);
  expect(labelChanges(before, before)).toEqual([]);
});
