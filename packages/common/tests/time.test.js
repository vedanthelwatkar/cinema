'use strict';
const { businessDate, localParts, addSeconds } = require('../src/time');

describe('businessDate', () => {
  const IST = 'Asia/Kolkata';
  test('05:59 IST belongs to the previous business day, 06:00 to the same day', () => {
    // 2026-12-05 05:59 IST = 2026-12-05T00:29Z ; 06:00 IST = 00:30Z
    expect(businessDate(new Date('2026-12-05T00:29:00Z'), IST)).toBe('2026-12-04');
    expect(businessDate(new Date('2026-12-05T00:30:00Z'), IST)).toBe('2026-12-05');
  });

  test('custom start hour and month/year boundaries', () => {
    expect(businessDate(new Date('2027-01-01T01:00:00Z'), IST, 8)).toBe('2026-12-31'); // 06:30 IST
    expect(businessDate(new Date('2027-03-01T00:00:00Z'), IST)).toBe('2027-02-28'); // 05:30 IST
    expect(businessDate(new Date('2026-12-05T00:00:00Z'), IST, 0)).toBe('2026-12-05');
  });

  test('rejects bad input', () => {
    expect(() => businessDate(new Date('x'), IST)).toThrow();
    expect(() => businessDate(new Date(), IST, 24)).toThrow();
  });

  test('localParts and addSeconds', () => {
    expect(localParts(new Date('2026-12-04T18:30:00Z'), IST)).toEqual({
      year: 2026,
      month: 12,
      day: 5,
      hour: 0,
    });
    expect(addSeconds(new Date('2026-12-04T00:00:00Z'), 480).toISOString()).toBe('2026-12-04T00:08:00.000Z');
  });
});
