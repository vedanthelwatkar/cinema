import { describe, expect, test } from 'vitest';
import { formatDateTime, utcToZoned, zonedToUtc } from './time';

// R30: wall time in a cinema's zone → UTC must be exact around DST changes and refuse junk.
describe('zonedToUtc', () => {
  test('13 hours from UTC too: a repeated time is the first, a skipped one moves on', () => {
    expect(zonedToUtc('2026-04-05T02:30', 'Pacific/Auckland')).toBe('2026-04-04T13:30:00.000Z');
    expect(utcToZoned(zonedToUtc('2026-09-27T02:30', 'Pacific/Auckland'), 'Pacific/Auckland')).toBe(
      '2026-09-27T03:30',
    );
  });

  test('IST (no DST) round-trips', () => {
    expect(zonedToUtc('2026-12-24T18:30', 'Asia/Kolkata')).toBe('2026-12-24T13:00:00.000Z');
    expect(utcToZoned('2026-12-24T13:00:00.000Z', 'Asia/Kolkata')).toBe('2026-12-24T18:30');
  });

  test('a wall time skipped by spring-forward moves forward, not back', () => {
    // New York, 8 Mar 2026: 02:00 EST jumps to 03:00 EDT; 02:30 does not exist.
    expect(zonedToUtc('2026-03-08T02:30', 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
    expect(utcToZoned('2026-03-08T07:30:00.000Z', 'America/New_York')).toBe('2026-03-08T03:30');
  });

  test('a repeated wall time (fall-back) is the earlier instant', () => {
    // New York, 1 Nov 2026: 01:30 happens twice; the first is EDT (UTC−4).
    expect(zonedToUtc('2026-11-01T01:30', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z');
  });

  test('ordinary times either side of a change are exact', () => {
    expect(zonedToUtc('2026-03-08T01:59', 'America/New_York')).toBe('2026-03-08T06:59:00.000Z');
    expect(zonedToUtc('2026-03-08T03:00', 'America/New_York')).toBe('2026-03-08T07:00:00.000Z');
  });

  test.each([
    'x2026-12-24T18:30',
    '2026-12-24T18:30junk',
    '2026-02-30T10:00',
    '2026-13-01T10:00',
    '2026-12-24T24:00',
    '2026-12-24T10:60',
    '',
  ])('refuses %j', (v) => {
    expect(() => zonedToUtc(v, 'Asia/Kolkata')).toThrow(/Invalid local time/);
  });

  test('seconds are accepted when given', () => {
    expect(zonedToUtc('2026-12-24T18:30:15', 'Asia/Kolkata')).toBe('2026-12-24T13:00:15.000Z');
  });
});

describe('formatDateTime', () => {
  test('formats in the given zone; empty stays empty', () => {
    expect(formatDateTime('2026-12-24T13:00:00.000Z', 'Asia/Kolkata')).toBe('24 Dec 2026, 18:30');
    expect(formatDateTime(null, 'Asia/Kolkata')).toBe('');
  });
});
