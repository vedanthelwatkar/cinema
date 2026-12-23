'use strict';
// Re-runnable: inserts only rows whose natural key is missing. Never updates or deletes.
const { QueryTypes } = require('sequelize');
const data = require('./data/global-masters');

async function keys(qi, sql) {
  const rows = await qi.sequelize.query(sql, { type: QueryTypes.SELECT });
  return rows;
}

// Natural keys compare case-insensitively, as the database's unique keys do (A4.17): a row an
// admin renamed only in case ("Sci-fi" → "Sci-Fi") is found, not inserted again (which the UQ
// would refuse, failing the whole seed).
const norm = (k) => (typeof k === 'string' ? k.toLowerCase() : k);

async function insertMissing(qi, table, rows, existingSql, keyOf) {
  const existing = new Set((await keys(qi, existingSql)).map((r) => norm(keyOf(r))));
  const missing = rows.filter((r) => !existing.has(norm(keyOf(r))));
  if (missing.length) await qi.bulkInsert(table, missing);
  return missing.length;
}

/**
 * Insert the rows of Master.<table> that are missing: admins can correct codes and names, and each is
 * unique, so a row is missing only when none of its keys is taken. A row keeps the client's id when
 * that id is free; otherwise, and for our own rows, the database numbers it (from 1,000,000).
 * `was` (a city's earlier name) is a key only, not a column.
 */
async function insertClientRows(qi, table, rows, existingSql, keysOf) {
  const id = `${table}Id`;
  const existing = await keys(qi, existingSql);
  const have = new Set(existing.flatMap(keysOf).map(norm));
  const ids = new Set(existing.map((r) => r[id]));
  const missing = rows
    .filter((r) => !keysOf(r).some((k) => have.has(norm(k))))
    .map(({ was: _was, ...r }) => r);
  const target = { tableName: table, schema: 'Master' };
  const withId = missing.filter((r) => r[id] && !ids.has(r[id]));
  const numbered = missing.filter((r) => !withId.includes(r)).map(({ [id]: _taken, ...r }) => r);
  // autoIncrement tells Sequelize to switch IDENTITY_INSERT on around the statement.
  if (withId.length) await qi.bulkInsert(target, withId, {}, { [id]: { autoIncrement: true } });
  if (numbered.length) await qi.bulkInsert(target, numbered);
}

class CaseInsensitiveMap extends Map {
  get(k) {
    return super.get(norm(k));
  }
  has(k) {
    return super.has(norm(k));
  }
}

const idMap = async (qi, sql, keyCol) =>
  new CaseInsensitiveMap((await keys(qi, sql)).map((r) => [norm(r[keyCol]), r.Id]));

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    await insertMissing(qi, 'Language', data.languages, 'SELECT Code FROM dbo.Language', (r) => r.Code);
    await insertClientRows(
      qi,
      'Currency',
      data.currencies,
      'SELECT CurrencyId, CurrencyCode, CurrencyName FROM Master.Currency',
      (r) => [`c:${r.CurrencyCode}`, `n:${r.CurrencyName}`],
    );
    await insertClientRows(
      qi,
      'TimeZone',
      data.timeZones,
      'SELECT TimeZoneId, TimeZoneCode, TimeZoneName FROM Master.TimeZone',
      (r) => [`c:${r.TimeZoneCode}`, `n:${r.TimeZoneName}`],
    );

    const currency = await idMap(
      qi,
      'SELECT CurrencyId AS Id, CurrencyCode FROM Master.Currency',
      'CurrencyCode',
    );
    const tz = await idMap(qi, 'SELECT TimeZoneId AS Id, TimeZoneCode FROM Master.TimeZone', 'TimeZoneCode');
    const lang = await idMap(qi, 'SELECT Id, Code FROM dbo.Language', 'Code');

    await insertClientRows(
      qi,
      'Country',
      data.countries.map(({ currency: c, timeZone: t, language: l, ...rest }) => ({
        ...rest,
        CurrencyId: currency.get(c),
        TimeZoneId: tz.get(t),
        LanguageId: lang.get(l),
      })),
      'SELECT CountryId, ISOAlpha2Code, ISOAlpha3Code, CountryName FROM Master.Country',
      (r) => [`2:${r.ISOAlpha2Code}`, `3:${r.ISOAlpha3Code}`, `n:${r.CountryName}`],
    );
    const country = await idMap(
      qi,
      'SELECT CountryId AS Id, ISOAlpha2Code FROM Master.Country',
      'ISOAlpha2Code',
    );
    const india = country.get('IN');

    await insertClientRows(
      qi,
      'State',
      data.states.map((s) => ({
        ...s,
        CountryId: india,
        TimeZoneId: tz.get('Asia/Kolkata'),
        CurrencyId: currency.get('INR'),
      })),
      'SELECT StateId, CountryId, StateCode, StateName, GSTStateCode, LGDStateCode FROM Master.State',
      (r) => [
        `${r.CountryId}:c:${r.StateCode}`,
        `${r.CountryId}:n:${r.StateName}`,
        ...(r.GSTStateCode ? [`${r.CountryId}:g:${r.GSTStateCode}`] : []),
        ...(r.LGDStateCode ? [`${r.CountryId}:l:${r.LGDStateCode}`] : []),
      ],
    );
    // A seeded city's state: by its name, else its code or GST code (an admin corrected them).
    const stateRows = (
      await keys(qi, 'SELECT StateId AS Id, CountryId, StateCode, StateName, GSTStateCode FROM Master.State')
    ).filter((r) => r.CountryId === india);
    const byCode = new CaseInsensitiveMap(stateRows.map((r) => [norm(r.StateCode), r.Id]));
    const byName = new CaseInsensitiveMap(stateRows.map((r) => [norm(r.StateName), r.Id]));
    const byGst = new Map(stateRows.map((r) => [r.GSTStateCode, r.Id]));
    const stateId = new Map(
      data.states.map((s) => [
        s.StateCode,
        byName.get(s.StateName) ?? byCode.get(s.StateCode) ?? byGst.get(s.GSTStateCode),
      ]),
    );
    await insertClientRows(
      qi,
      'City',
      [...data.cities, ...data.ownCities].map(({ state, ...c }) => ({
        ...c,
        StateId: stateId.get(state),
        TimeZoneId: tz.get('Asia/Kolkata'),
      })),
      'SELECT CityId, StateId, CityCode, CityName, LGDLocalBodyCode FROM Master.City',
      (r) => [
        `${r.StateId}:n:${r.CityName}`,
        ...(r.was ? [`${r.StateId}:n:${r.was}`] : []),
        ...(r.CityCode ? [`${r.StateId}:c:${r.CityCode}`] : []),
        ...(r.LGDLocalBodyCode ? [`l:${r.LGDLocalBodyCode}`] : []),
      ],
    );

    await insertMissing(qi, 'Genre', data.genres, 'SELECT Name FROM dbo.Genre', (r) => r.Name);
    await insertMissing(
      qi,
      'CensorRating',
      data.censorRatings.map((r) => ({ ...r, CountryId: india })),
      'SELECT CountryId, Code FROM dbo.CensorRating',
      (r) => `${r.CountryId}:${r.Code}`,
    );
    await insertMissing(
      qi,
      'MovieFormat',
      data.movieFormats,
      'SELECT Code FROM dbo.MovieFormat',
      (r) => r.Code,
    );
    await insertMissing(
      qi,
      'SoundFormat',
      data.soundFormats,
      'SELECT Code FROM dbo.SoundFormat',
      (r) => r.Code,
    );
    // Scope v2 masters (migration 202612220900). Code and Name are both unique here: skip a
    // row when either is already taken (a row an admin renamed or re-coded must not make the
    // seed fail on the other key).
    const missingByCodeOrName = async (table, rows, sql) => {
      const have = await keys(qi, sql);
      const codes = new Set(have.map((r) => norm(r.Code)));
      const names = new Set(have.map((r) => norm(r.Name)));
      const missing = rows.filter((r) => !codes.has(norm(r.Code)) && !names.has(norm(r.Name)));
      if (missing.length) await qi.bulkInsert(table, missing);
    };
    await missingByCodeOrName(
      'ProjectionType',
      data.projectionTypes,
      'SELECT Code, Name FROM dbo.ProjectionType',
    );
    await missingByCodeOrName('FilmIndustry', data.filmIndustries, 'SELECT Code, Name FROM dbo.FilmIndustry');
    await missingByCodeOrName('Bank', data.banks, 'SELECT Code, Name FROM dbo.Bank');
    await missingByCodeOrName(
      'PaymentGateway',
      data.paymentGateways,
      'SELECT Code, Name FROM dbo.PaymentGateway',
    );
    await insertMissing(
      qi,
      'UnitOfMeasure',
      data.unitsOfMeasure,
      'SELECT Code FROM dbo.UnitOfMeasure',
      (r) => r.Code,
    );
  },

  async down() {
    // Master data is referenced by tenant data; never removed automatically.
    throw new Error('global-masters seeder down() is not supported');
  },
};
