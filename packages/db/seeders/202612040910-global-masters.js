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
    await insertMissing(qi, 'Currency', data.currencies, 'SELECT Code FROM dbo.Currency', (r) => r.Code);
    await insertMissing(
      qi,
      'TimeZone',
      data.timeZones,
      'SELECT IanaName FROM dbo.TimeZone',
      (r) => r.IanaName,
    );
    await insertMissing(qi, 'Language', data.languages, 'SELECT Code FROM dbo.Language', (r) => r.Code);

    const currency = await idMap(qi, 'SELECT Id, Code FROM dbo.Currency', 'Code');
    const tz = await idMap(qi, 'SELECT Id, IanaName FROM dbo.TimeZone', 'IanaName');
    const lang = await idMap(qi, 'SELECT Id, Code FROM dbo.Language', 'Code');

    const countries = data.countries.map(({ currency: c, timeZone: t, language: l, ...rest }) => ({
      ...rest,
      CurrencyId: currency.get(c),
      TimeZoneId: tz.get(t),
      LanguageId: lang.get(l),
    }));
    // Admins can correct codes and names, and every one of them is unique: a row is missing only
    // when none of its unique values is taken.
    const taken = async (table, sql, keysOf, rows) => {
      const have = new Set((await keys(qi, sql)).flatMap(keysOf).map(norm));
      const missing = rows.filter((r) => !keysOf(r).some((k) => have.has(norm(k))));
      if (missing.length) await qi.bulkInsert(table, missing);
    };
    await taken(
      'Country',
      'SELECT Iso2, Iso3, Name FROM dbo.Country',
      (r) => [`2:${r.Iso2}`, `3:${r.Iso3}`, `n:${r.Name}`],
      countries,
    );
    const country = await idMap(qi, 'SELECT Id, Iso2 FROM dbo.Country', 'Iso2');
    const india = country.get('IN');

    const states = data.states.map((s) => ({
      ...s,
      CountryId: india,
      TimeZoneId: tz.get('Asia/Kolkata'),
      CurrencyId: currency.get('INR'),
    }));
    await taken(
      'State',
      'SELECT CountryId, Code, Name FROM dbo.State',
      (r) => [`${r.CountryId}:c:${r.Code}`, `${r.CountryId}:n:${r.Name}`],
      states,
    );
    // A seeded city's state: by its code, else by its name (an admin corrected the code).
    const stateRows = (await keys(qi, 'SELECT Id, CountryId, Code, Name FROM dbo.State')).filter(
      (r) => r.CountryId === india,
    );
    const byCode = new CaseInsensitiveMap(stateRows.map((r) => [norm(r.Code), r.Id]));
    const byName = new CaseInsensitiveMap(stateRows.map((r) => [norm(r.Name), r.Id]));
    const stateId = new Map(data.states.map((s) => [s.Code, byCode.get(s.Code) ?? byName.get(s.Name)]));

    const cities = data.cities.map(({ state, ...c }) => ({
      ...c,
      StateId: stateId.get(state),
      TimeZoneId: tz.get('Asia/Kolkata'),
    }));
    await taken(
      'City',
      'SELECT StateId, Code, Name FROM dbo.City',
      (r) => [...(r.Code ? [`${r.StateId}:c:${r.Code}`] : []), `${r.StateId}:n:${r.Name}`],
      cities,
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
