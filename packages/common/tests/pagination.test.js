'use strict';
const Joi = require('joi');
const {
  listQuery,
  toFindOptions,
  pageResult,
  cursorQuery,
  encodeCursor,
  decodeCursor,
  MAX_OFFSET_ROWS,
} = require('../src/pagination');

const sortMap = { name: 'Name', createdAt: 'CreatedAtUtc' };
const schema = Joi.object(listQuery(sortMap, '-createdAt'));
const v = (q) => schema.validate(q, { convert: true, stripUnknown: true });

describe('pagination', () => {
  test('defaults: page 1, 25 per page, default sort', () => {
    expect(v({}).value).toEqual({ page: 1, pageSize: 25, sort: '-createdAt' });
  });

  test('pageSize max 100', () => {
    expect(v({ pageSize: 101 }).error).toBeDefined();
    expect(v({ pageSize: 100 }).value.pageSize).toBe(100);
  });

  test('A5.6: an offset deeper than MAX_OFFSET_ROWS is a 400 (page × pageSize)', () => {
    expect(MAX_OFFSET_ROWS).toBe(10000);
    expect(v({ page: 400, pageSize: 25 }).error).toBeUndefined();
    expect(v({ page: 401, pageSize: 25 }).error).toBeDefined();
    expect(v({ page: 100, pageSize: 100 }).error).toBeUndefined();
    expect(v({ page: 101, pageSize: 100 }).error).toBeDefined();
    expect(v({ page: 401 }).error).toBeDefined(); // default pageSize 25
  });

  test('A49: keyset cursors round-trip; anything else is a 400', () => {
    const c = encodeCursor({ at: new Date('2026-12-10T10:00:00.123Z'), id: 42 });
    expect(decodeCursor(c)).toEqual({ at: new Date('2026-12-10T10:00:00.123Z'), id: 42 });
    const cs = Joi.object(cursorQuery());
    expect(cs.validate({}).value).toEqual({ pageSize: 25 });
    expect(cs.validate({ cursor: c }).value.cursor).toEqual({
      at: new Date('2026-12-10T10:00:00.123Z'),
      id: 42,
    });
    for (const bad of [
      'x',
      encodeCursor({ at: 'nope', id: 1 }),
      'e30',
      Buffer.from(JSON.stringify(['2026-12-10T00:00:00.000Z', '1234567890123456'])).toString('base64url'),
      Buffer.from('[1]').toString('base64url'),
    ])
      expect(cs.validate({ cursor: bad }).error).toBeDefined();
  });

  test('unknown sort is a validation error (400)', () => {
    expect(v({ sort: 'PasswordHash' }).error).toBeDefined();
    expect(v({ sort: 'name; DROP TABLE x' }).error).toBeDefined();
  });

  test('maps to Sequelize options through the allow-list only', () => {
    expect(toFindOptions({ page: 3, pageSize: 10, sort: '-name' }, sortMap)).toEqual({
      limit: 10,
      offset: 20,
      order: [
        ['Name', 'DESC'],
        ['Id', 'ASC'],
      ],
    });
    expect(() => toFindOptions({ page: 1, pageSize: 10, sort: 'other' }, sortMap)).toThrow();
  });

  test('misconfigured allow-list fails at definition time', () => {
    expect(() => listQuery({}, 'x')).toThrow();
    expect(() => listQuery(sortMap, 'other')).toThrow();
  });

  test('pageResult shape', () => {
    expect(pageResult([1], 5, { page: 1, pageSize: 25 })).toEqual({
      items: [1],
      page: 1,
      pageSize: 25,
      total: 5,
    });
  });
});

test('A27: a sort key that only exists on Object.prototype is not in the allow-list', () => {
  const { toFindOptions } = require('../src/pagination');
  for (const sort of ['constructor', '-toString', '__proto__'])
    expect(() => toFindOptions({ page: 1, pageSize: 25, sort }, { name: 'Name' })).toThrow(/allow-list/);
});
