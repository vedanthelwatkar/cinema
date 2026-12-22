'use strict';
// F1: a Date in `replacements` or `bind` reaches SQL Server as UTC text, whatever the process's
// time zone. Sequelize alone writes it in local time with an offset, which DATETIME2 drops.
const { Sequelize } = require('sequelize');
const { injectReplacements } = require('sequelize/lib/utils/sql');
const { createSequelize } = require('../src/sequelize');
const { utcText, datesToUtcText, installUtcQuery } = require('../src/utcText');

const AT = new Date('2026-12-25T10:00:00.000Z');
const cfg = { DB_NAME: 'd', DB_USER: 'u', DB_PASSWORD: 'p', DB_HOST: 'localhost', DB_PORT: 1433 };

/** The text Sequelize writes for AT in this process's zone, e.g. '2026-12-25 15:30:00.000 +05:30'. */
function localText(d) {
  const off = -d.getTimezoneOffset();
  const p = (n) => String(Math.abs(n)).padStart(2, '0');
  const l = new Date(d.getTime() + off * 60000).toISOString();
  return `${l.slice(0, 10)} ${l.slice(11, 23)} ${off < 0 ? '-' : '+'}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}

test('the reason: Sequelize writes a Date replacement in local time with an offset', () => {
  const s = new Sequelize('d', 'u', 'p', { dialect: 'mssql', timezone: '+00:00', logging: false });
  // Local time and offset (in IST: '2026-12-25 15:30:00.000 +05:30'), not the instance's +00:00.
  expect(injectReplacements('SELECT :at', s.dialect, { at: AT })).toBe(`SELECT '${localText(AT)}'`);
});

test('utcText: ISO with T and milliseconds, no zone; refuses an invalid date', () => {
  expect(utcText(AT)).toBe('2026-12-25T10:00:00.000');
  expect(utcText('2026-12-25T15:30:00+05:30')).toBe('2026-12-25T10:00:00.000');
  expect(() => utcText('nope')).toThrow(TypeError);
});

test('datesToUtcText: objects, arrays and Dates inside arrays; other values untouched', () => {
  expect(datesToUtcText({ a: AT, b: [AT, 1], c: 'x', d: null })).toEqual({
    a: '2026-12-25T10:00:00.000',
    b: ['2026-12-25T10:00:00.000', 1],
    c: 'x',
    d: null,
  });
  expect(datesToUtcText([AT])).toEqual(['2026-12-25T10:00:00.000']);
  expect(datesToUtcText(undefined)).toBeUndefined();
});

test('installUtcQuery: query() sees UTC text in replacements and bind, the caller’s object is not changed', async () => {
  const calls = [];
  const fake = { query: async (sql, opts) => calls.push([sql, opts]) };
  installUtcQuery(fake);
  const replacements = { at: AT };
  await fake.query('SELECT :at', { replacements, type: 'SELECT' });
  await fake.query('SELECT $at', { bind: { at: AT } });
  await fake.query('SELECT 1');
  expect(calls[0][1]).toEqual({ replacements: { at: '2026-12-25T10:00:00.000' }, type: 'SELECT' });
  expect(calls[1][1]).toEqual({ bind: { at: '2026-12-25T10:00:00.000' } });
  expect(calls[2][1]).toBeUndefined();
  expect(replacements.at).toBe(AT);
});

test('installUtcQuery: the { query, values } / { query, bind } form too; an invalid Date rejects', async () => {
  const fake = { query: jest.fn(async () => []) };
  installUtcQuery(fake);
  const { query } = fake;
  const calls = [];
  const inner = { query: async (sql) => calls.push(sql) };
  installUtcQuery(inner);
  await inner.query({ query: 'SELECT ?', values: [AT] });
  await inner.query({ query: 'SELECT $1', bind: [AT] });
  expect(calls).toEqual([
    { query: 'SELECT ?', values: ['2026-12-25T10:00:00.000'] },
    { query: 'SELECT $1', bind: ['2026-12-25T10:00:00.000'] },
  ]);
  await expect(query('SELECT :at', { replacements: { at: new Date('nope') } })).rejects.toThrow(TypeError);
});

test('every instance createSequelize makes (app and system pools) converts', async () => {
  const spy = jest.spyOn(Sequelize.prototype, 'query').mockResolvedValue([]);
  try {
    const s = createSequelize(cfg);
    await s.query('SELECT :at', { replacements: { at: AT } });
    expect(spy.mock.calls[0][1].replacements.at).toBe('2026-12-25T10:00:00.000');
    expect(injectReplacements('SELECT :at', s.dialect, spy.mock.calls[0][1].replacements)).toBe(
      "SELECT N'2026-12-25T10:00:00.000'",
    );
    await s.close();
  } finally {
    spy.mockRestore();
  }
});
