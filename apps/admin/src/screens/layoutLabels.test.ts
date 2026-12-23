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
  guessLabelChanges,
  labelChangesFrom,
  origins,
  ownOrigins,
  parseWhole,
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

test('guessLabelChanges lists seats whose label differs at the same position; added and removed are not changes', () => {
  const before = row('A', 0, [1, 2, 5]);
  const after = [seat('A', 1, 0, 0), seat('A', 3, 1, 0), seat('B', 1, 0, 1)];
  expect(guessLabelChanges(before, after)).toEqual([{ x: 1, y: 0, from: 'A2', to: 'A3' }]);
  expect(guessLabelChanges(before, before)).toEqual([]);
});

describe('guessLabelChanges follows the chair, not the grid cell', () => {
  const hall = [1, 2, 3].flatMap((_, y) => row('ABC'[y]!, y, [1, 2, 3, 4, 5, 6, 7, 8]));
  const base = fromSeats(grid, hall);
  const changes = (l: Layout) =>
    guessLabelChanges(hall, toRequest(l).seats as unknown as Seat[]).map((c) => [c.from, c.to]);

  test('an inserted aisle and gap row change nothing', () => {
    expect(changes(insertRow(insertColumn(base, 4), 1))).toEqual([]);
    expect(changes(insertColumn(insertColumn(base, 2), 6))).toEqual([]);
  });

  test('a rename is still found next to an inserted aisle', () => {
    const l = insertColumn(ok(setSeatNumber(base, key(7, 1), 20)), 4);
    expect(changes(l)).toEqual([['B8', 'B20']]);
  });

  test('erase the first seat and Renumber: every seat of that row is listed', () => {
    const l = renumber(applyTool(base, 'erase', [key(0, 0)], null));
    expect(changes(l)).toEqual([2, 3, 4, 5, 6, 7, 8].map((n) => [`A${n}`, `A${n - 1}`]));
  });

  test('erase the whole first column and Renumber: listed, not taken for an inserted column', () => {
    const l = renumber(applyTool(base, 'erase', [key(0, 0), key(0, 1), key(0, 2)], null));
    expect(changes(l)).toHaveLength(21);
  });

  test('a new chair that takes a removed chair’s label is listed', () => {
    let l = applyTool(base, 'erase', [key(0, 0)], null);
    l = applyTool(l, 'seat', [key(9, 0)], 1);
    expect(changes(ok(setSeatNumber(l, key(9, 0), 1)))).toEqual([[null, 'A1']]);
  });
});

test('an automatic seat can be pinned to the number it shows', () => {
  const l = applyTool(fromSeats(grid, []), 'seat', [key(0, 0), key(1, 0), key(2, 0)], 1);
  const pinned = ok(setSeatNumber(l, key(1, 0), 2));
  expect(pinned.cells.get(key(1, 0))!.number).toBe(2);
  expect(labels(pinned)).toEqual(['A1', 'A2', 'A3']);
});

describe('labelChangesFrom: every chair carries its old label (N2)', () => {
  const hall = [0, 1, 2].flatMap((y) => row('ABC'[y]!, y, [1, 2, 3, 4, 5, 6, 7, 8]));
  const base = fromSeats(grid, hall, ownOrigins(hall));
  const changes = (l: Layout) =>
    labelChangesFrom(origins(l)!, hall, toRequest(l).seats as unknown as Seat[]).map((c) => [c.from, c.to]);
  const withRowUnderA = () => {
    const l = insertRow(base, 1);
    return applyTool(
      l,
      'seat',
      [0, 1, 2, 3, 4, 5, 6, 7].map((x) => key(x, 1)),
      1,
    );
  };

  test('a full row added under A: without Renumber nothing changes name', () => {
    expect(changes(withRowUnderA())).toEqual([]);
  });

  test('a full row added under A, then Renumber: all 16 renamed chairs and the 8 new ones are listed', () => {
    const list = changes(renumber(withRowUnderA()));
    expect(list.filter(([from]) => from !== null)).toHaveLength(16);
    expect(list.filter(([from]) => from === null).map(([, to]) => to)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `B${n}`),
    );
  });

  test('aisles change nothing; the labels survive painting, pairing, saving and loading again', () => {
    let l = insertRow(insertColumn(base, 4), 1);
    l = applyTool(l, 'couple', [key(0, 0), key(1, 0)], null);
    l = applyTool(l, 'paint', [key(0, 0)], 2);
    expect(changes(l)).toEqual([]);
    const saved = toRequest(l).seats as unknown as Seat[];
    const again = fromSeats({ rows: l.rows, cols: l.cols }, saved, origins(l));
    expect(origins(again)).toEqual(origins(l));
  });

  test('a draft from an earlier session does not claim to know', () => {
    expect(origins(fromSeats(grid, hall))).toBeNull();
  });
});

test('parseWhole refuses what a number field would quietly change (N3)', () => {
  expect(parseWhole(' 15 ', 100)).toEqual({ value: 15 });
  expect(parseWhole('', 100)).toEqual({ value: null });
  for (const bad of ['1000', '0', '-3', '1.5', '12a', '1e2'])
    expect(parseWhole(bad, 999)).toHaveProperty('error');
});
