'use strict';
const {
  businessDate,
  businessTimeToUtc,
  cinemaClock,
  localParts,
  addSeconds,
  addDays,
} = require('../src/time');

describe('businessDate', () => {
  const IST = 'Asia/Kolkata';
  test('05:59 IST belongs to the previous business day, 06:00 to the same day', () => {
    // 2026-12-05 05:59 IST = 2026-12-05T00:29Z ; 06:00 IST = 00:30Z
    expect(businessDate(new Date('2026-12-05T00:29:00Z'), IST, 6)).toBe('2026-12-04');
    expect(businessDate(new Date('2026-12-05T00:30:00Z'), IST, 6)).toBe('2026-12-05');
  });

  test('custom start hour and month/year boundaries', () => {
    expect(businessDate(new Date('2027-01-01T01:00:00Z'), IST, 8)).toBe('2026-12-31'); // 06:30 IST
    expect(businessDate(new Date('2027-03-01T00:00:00Z'), IST, 6)).toBe('2027-02-28'); // 05:30 IST
    expect(businessDate(new Date('2026-12-05T00:00:00Z'), IST, 0)).toBe('2026-12-05');
  });

  test('rejects bad input', () => {
    expect(() => businessDate(new Date('x'), IST, 6)).toThrow();
    expect(() => businessDate(new Date(), IST, 24)).toThrow();
    // no default day start: a caller that forgets it fails instead of guessing
    expect(() => businessDate(new Date(), IST)).toThrow('startHour');
  });

  test('cinemaClock keeps the zone and the day start together', () => {
    jest.useFakeTimers({ now: new Date('2026-12-04T21:30:00Z') }); // 03:00 IST on the 5th
    try {
      expect(cinemaClock(IST, 6).today()).toBe('2026-12-04');
      expect(cinemaClock(IST, 2).today()).toBe('2026-12-05');
      expect(cinemaClock(IST, 6).dateOf(new Date('2026-12-05T00:30:00Z'))).toBe('2026-12-05');
    } finally {
      jest.useRealTimers();
    }
  });

  test('addDays crosses months, years and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
  });

  test('localParts and addSeconds', () => {
    expect(localParts(new Date('2026-12-04T18:30:00Z'), IST)).toEqual({
      year: 2026,
      month: 12,
      day: 5,
      hour: 0,
      minute: 0,
    });
    expect(addSeconds(new Date('2026-12-04T00:00:00Z'), 480).toISOString()).toBe('2026-12-04T00:08:00.000Z');
  });
});

describe('businessTimeToUtc (D97)', () => {
  const IST = 'Asia/Kolkata';
  const at = (date, time, zone = IST, start = 6) =>
    businessTimeToUtc({ businessDate: date, time }, zone, start)?.toISOString() ?? null;

  test('a time before the day start is early the next calendar day', () => {
    expect(at('2026-12-25', '18:30')).toBe('2026-12-25T13:00:00.000Z');
    expect(at('2026-12-25', '06:00')).toBe('2026-12-25T00:30:00.000Z');
    expect(at('2026-12-25', '05:59')).toBe('2026-12-26T00:29:00.000Z');
    expect(at('2026-12-25', '00:30')).toBe('2026-12-25T19:00:00.000Z');
    expect(at('2026-12-31', '00:30')).toBe('2026-12-31T19:00:00.000Z');
    expect(at('2026-12-25', '00:30', IST, 0)).toBe('2026-12-24T19:00:00.000Z');
  });

  test('it is the inverse of the clock, for every half hour of a day', () => {
    for (const zone of [IST, 'America/New_York', 'Asia/Kathmandu', 'UTC']) {
      const clock = cinemaClock(zone, 6);
      for (let i = 0; i < 48; i += 1) {
        const time = `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`;
        const utc = clock.toUtc({ businessDate: '2026-02-28', time });
        expect([clock.dateOf(utc), clock.timeOf(utc)]).toEqual(['2026-02-28', time]);
      }
    }
  });

  test('clock changes: a skipped time is null, a repeated one is the first', () => {
    const NY = 'America/New_York'; // forward on 8 March 2026 at 02:00, back on 1 November at 02:00
    expect(at('2026-03-08', '02:30', NY, 0)).toBeNull();
    expect(at('2026-03-08', '01:59', NY, 0)).toBe('2026-03-08T06:59:00.000Z');
    expect(at('2026-03-08', '03:00', NY, 0)).toBe('2026-03-08T07:00:00.000Z');
    expect(at('2026-11-01', '01:30', NY, 0)).toBe('2026-11-01T05:30:00.000Z'); // still summer time
    expect(at('2026-11-01', '02:00', NY, 0)).toBe('2026-11-01T07:00:00.000Z');
  });

  test('rejects bad input', () => {
    for (const [d, t] of [
      ['2026-02-30', '10:00'],
      ['2026-2-3', '10:00'],
      ['2026-02-03', '24:00'],
      ['2026-02-03', '9:00'],
    ])
      expect(() => at(d, t)).toThrow(TypeError);
    expect(() => businessTimeToUtc({ businessDate: '2026-02-03', time: '10:00' }, IST)).toThrow('startHour');
  });
});
