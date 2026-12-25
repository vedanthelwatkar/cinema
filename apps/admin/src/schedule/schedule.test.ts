import { describe, expect, test } from 'vitest';
import { ApiError } from '../api/http';
import { detail, show } from '../test/scheduleServer';
import { addDays, businessToday, dayLabel, isDay, weekFrom } from './dates';
import { refusalText } from './showErrors';
import { onVisibleFields, priceRows, showValues, toShowBody } from './showForm';
import { dayAxis, packLanes, placeShow, screenRows } from './timeline';

const clock = {
  cinemaId: 1,
  name: 'M',
  timeZone: 'Asia/Kolkata',
  dayStartHour: 6,
  trailerMinutes: 0,
  bookingClosesMinutes: -10,
};

describe('business dates', () => {
  test('are counted as calendar days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(weekFrom('2026-12-28')).toHaveLength(7);
    expect(weekFrom('2026-12-28')[6]).toBe('2027-01-03');
    expect(dayLabel('2026-12-24')).toMatch(/Thu.*24 Dec/);
  });

  test('a date from the URL must be a real one', () => {
    expect(isDay('2026-12-24')).toBe(true);
    for (const bad of [null, '', '2026-02-30', '2026-13-01', '0202-12-24', 'today'])
      expect(isDay(bad)).toBe(false);
  });

  test('before the day start it is still yesterday at the cinema', () => {
    // 05:59 and 06:00 in Mumbai
    expect(businessToday('Asia/Kolkata', 6, new Date('2026-12-24T00:29:00Z'))).toBe('2026-12-23');
    expect(businessToday('Asia/Kolkata', 6, new Date('2026-12-24T00:30:00Z'))).toBe('2026-12-24');
  });
});

describe('timeline', () => {
  test('starts at the day start and places a show by UTC differences', () => {
    const axis = dayAxis('2026-12-24', clock, [show]);
    expect(axis.minutes).toBe(24 * 60);
    expect(axis.hours[0]!.label).toBe('06:00');
    expect(axis.hours[18]!.label).toBe('00:00');
    // 18:30 is 12.5 hours after 06:00
    expect(placeShow(show, axis)).toEqual({ start: 750, length: 165, cleaning: 15 });
  });

  test('is longer when a late show runs past the next day start', () => {
    const late = { ...show, startsAtUtc: '2026-12-24T22:30:00.000Z', endsAtUtc: '2026-12-25T01:00:00.000Z' };
    expect(dayAxis('2026-12-24', clock, [late]).minutes).toBe(25 * 60);
  });

  test('a cancelled show never covers the one that took its place', () => {
    const cancelled = { ...show, id: 4, status: 'CANCELLED' as const };
    const { lanes, laneOf } = packLanes([cancelled, show]);
    expect(lanes).toBe(2);
    expect(laneOf.get(show.id)).toBe(0);
    expect(laneOf.get(4)).toBe(1);
    expect(packLanes([]).lanes).toBe(1);
  });

  test('inactive screens are listed only when they have a show', () => {
    const screens = [
      { id: 11, name: 'Screen 1', isActive: false },
      { id: 12, name: 'Screen 2', isActive: false },
    ];
    expect(screenRows(screens, [show]).map((s) => s.id)).toEqual([11]);
    // the list could not be loaded: the shows still name their screens
    expect(screenRows([], [show])).toEqual([{ id: 11, name: 'Screen 1', isActive: false }]);
  });
});

describe('request body', () => {
  const rows = priceRows(
    [
      { id: 21, name: 'Gold', colorHex: '#FFD700', isActive: false },
      { id: 22, name: 'Silver', colorHex: '#C0C0C0', isActive: true },
      { id: 23, name: 'Old', colorHex: '#C0C0C0', isActive: false },
    ],
    detail.prices,
  );

  test('a saved show goes back as it was read, prices in the order of the rows', () => {
    expect(rows.map((r) => r.name)).toEqual(['Gold (inactive)', 'Silver']);
    const body = toShowBody(showValues(detail, rows), { rows, channels: undefined, sameFilm: true });
    expect(body).toMatchObject({ time: '18:30', intervalMinutes: 15, endCreditMinutes: 5, remarks: null });
    expect(body.prices).toEqual([
      { seatCategoryId: 21, pricePaise: 22000, price3dPaise: null },
      { seatCategoryId: 22, pricePaise: null, price3dPaise: null },
    ]);
    expect(body).not.toHaveProperty('salesChannels');
  });

  test('without the right to change prices they are left out', () => {
    const body = toShowBody(showValues(detail, rows), { rows: null, channels: undefined, sameFilm: true });
    expect(body).not.toHaveProperty('prices');
  });

  test('errors on hidden ids move to the price box and the channel list', () => {
    const err = new ApiError(400, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'x',
        requestId: 'r',
        details: [
          { path: 'body.prices.1.seatCategoryId', message: 'is inactive' },
          { path: 'body.salesChannels.0.salesChannelId', message: 'does not sell tickets' },
          { path: 'body.time', message: 'must be in the future' },
        ],
      },
    });
    expect((onVisibleFields(err, ['Web']) as ApiError).details).toEqual([
      { path: 'body.prices.1.pricePaise', message: 'is inactive' },
      { path: 'body.salesChannels', message: 'Web: does not sell tickets' },
      { path: 'body.time', message: 'must be in the future' },
    ]);
  });
});

test('a refused show of a list says what is wrong in words', () => {
  const refusal = (code: string, message: string, details: unknown) =>
    refusalText({ code, message, details } as Parameters<typeof refusalText>[0], 'Asia/Kolkata');
  expect(
    refusal('VALIDATION_ERROR', 'Request validation failed.', [
      { path: 'body.time', message: 'must be in the future', type: 'date.min' },
      { path: 'body.movieFormatId', message: 'is not supported by this screen', type: 'ref.invalid' },
    ]),
  ).toBe('Time must be in the future; Film format is not supported by this screen');
  expect(
    refusal('CONFLICT', 'Edit the show first.', {
      reason: 'NOT_ALLOWED_NOW',
      problems: [{ field: 'movieFormatId', message: 'is not supported by this screen' }],
    }),
  ).toBe('Edit the show first. Film format is not supported by this screen');
});
