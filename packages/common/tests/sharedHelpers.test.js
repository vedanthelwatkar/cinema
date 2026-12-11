'use strict';
// A6.12: the helpers that used to be copied across services.
const { invalid, fieldError, staleWrite, ValidationError, ConflictError } = require('../src/errors');
const { escapeLike } = require('../src/pagination');
const { isoOrNull } = require('../src/time');
const { ROUNDING } = require('../src/money');
const { TAX_ROUNDING } = require('../src/constants');

test('invalid / fieldError build a 400 VALIDATION_ERROR with field details', () => {
  const many = invalid([{ path: 'body.a', message: 'x', type: 't' }]);
  expect(many).toBeInstanceOf(ValidationError);
  expect(many).toMatchObject({ status: 400, code: 'VALIDATION_ERROR', details: [{ path: 'body.a' }] });
  expect(fieldError('body.b', 'is wrong').details).toEqual([
    { path: 'body.b', message: 'is wrong', type: 'any.invalid' },
  ]);
  expect(fieldError('body.b', 'gone', 'any.unknown').details[0].type).toBe('any.unknown');
});

test('staleWrite is a 409 STALE_WRITE', () => {
  const err = staleWrite();
  expect(err).toBeInstanceOf(ConflictError);
  expect(err).toMatchObject({ status: 409, code: 'STALE_WRITE' });
});

test('escapeLike brackets every LIKE wildcard and nothing else', () => {
  expect(escapeLike('50%_off [x]')).toBe('50[%][_]off [[]x]');
  expect(escapeLike('plain')).toBe('plain');
});

test('isoOrNull: dates and strings to ISO, null/undefined to null', () => {
  expect(isoOrNull(new Date('2026-12-11T10:00:00Z'))).toBe('2026-12-11T10:00:00.000Z');
  expect(isoOrNull('2026-12-11T10:00:00Z')).toBe('2026-12-11T10:00:00.000Z');
  expect(isoOrNull(null)).toBeNull();
  expect(isoOrNull(undefined)).toBeNull();
});

test('one rounding constant: money and the tax policy column share it', () => {
  expect(ROUNDING).toBe(TAX_ROUNDING);
});
