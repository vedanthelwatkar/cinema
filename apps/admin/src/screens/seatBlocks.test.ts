import { describe, expect, test } from 'vitest';
import { blockedCells, dayAllowed, isOver, otherLayoutsText } from './seatBlocks';

describe('seat blocks (A84)', () => {
  test('every active block is hatched, whatever page the table shows', () => {
    const cellOf = new Map(Array.from({ length: 40 }, (_, i) => [i + 1, `${i},0`]));
    const blocks = Array.from({ length: 40 }, (_, i) => ({ seatId: i + 1, releasedAtUtc: null }));
    blocks[3] = { seatId: 4, releasedAtUtc: '2026-12-01T00:00:00.000Z' as never };
    const cells = blockedCells(blocks, cellOf);
    expect(cells.size).toBe(39);
    expect(cells.has('39,0')).toBe(true);
    expect(cells.has('3,0')).toBe(false);
  });

  test('a block that ran out or was released has nothing left to release', () => {
    const at = '2026-12-24T10:00:00.000Z';
    const now = Date.parse(at);
    expect(isOver({ releasedAtUtc: null, toUtc: null }, now)).toBe(false);
    expect(isOver({ releasedAtUtc: null, toUtc: '2026-12-24T10:00:01.000Z' }, now)).toBe(false);
    expect(isOver({ releasedAtUtc: null, toUtc: at }, now)).toBe(true);
    expect(isOver({ releasedAtUtc: at, toUtc: null }, now)).toBe(true);
  });

  test('seats still on sale on other layouts are named by version', () => {
    expect(
      otherLayoutsText([
        { screenLayoutId: 7, version: 1, seatLabels: ['A1', 'A2'] },
        { screenLayoutId: 8, version: 2, seatLabels: ['A1'] },
      ]),
    ).toBe('v1: A1, A2; v2: A1');
  });

  test('the allowed days follow the cinema zone, not the browser', () => {
    // 9 Dec 2026 20:00 UTC = 10 Dec 01:30 in Kolkata. 8 Dec ends (Kolkata) at 8 Dec 18:29 UTC:
    // more than 24 h back. 9 Dec ends at 9 Dec 18:29 UTC: within 24 h.
    const now = Date.parse('2026-12-09T20:00:00.000Z');
    expect(dayAllowed('2026-12-08', 'Asia/Kolkata', now)).toBe(false);
    expect(dayAllowed('2026-12-09', 'Asia/Kolkata', now)).toBe(true);
    // The same instant in Honolulu (UTC−10) is 9 Dec 10:00: 8 Dec ends 9 Dec 09:59 UTC, allowed.
    expect(dayAllowed('2026-12-08', 'Pacific/Honolulu', now)).toBe(true);
  });
});
