'use strict';
// D103: scripts/load-client-masters.sql against a small made-up source.
const { QueryTypes } = require('sequelize');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { clientMasters, TABLES } = require('../../../scripts/integration/clientMasters');

let db;
let client;
const select = (sql) => db.query(sql, { type: QueryTypes.SELECT });
const FIXTURE_COUNTS = TABLES.map(
  (t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM Master.${t} WHERE ${t}Id BETWEEN 900001 AND 999999`,
).join(' UNION ALL ');
const counts = async () => Object.fromEntries((await select(FIXTURE_COUNTS)).map((r) => [r.t, r.n]));
const LOADED = {
  City: 1,
  District: 2,
  CityDistrictMapping: 1,
  PostalCode: 2,
  PostalArea: 4,
  Village: 2,
  PostalAreaMapping: 5,
  VillagePostalCodeMapping: 1,
};
const NOTHING = Object.fromEntries(TABLES.map((t) => [t, 0]));

beforeAll(() => {
  db = migratorSequelize();
  client = clientMasters(db);
});
beforeEach(() => client.createSource());
afterAll(async () => {
  await client.clean();
  await db.close();
});

test('loads every table with the ids kept, India time as UTC and no user of theirs', async () => {
  await client.load();
  expect(await counts()).toEqual(LOADED);
  const [row] = await select(
    `SELECT DistrictName, CreatedBy, CONVERT(VARCHAR(19), CreatedAt, 126) AS CreatedAt FROM Master.District WHERE DistrictId = 900001`,
  );
  expect(row).toEqual({ DistrictName: 'Fixture East', CreatedBy: 0, CreatedAt: '2026-12-21T16:54:00' });
});

test('a second run adds only what is missing and changes nothing we hold', async () => {
  await client.load();
  await db.query(`DELETE FROM Master.VillagePostalCodeMapping WHERE VillagePostalCodeMappingId = 900001;
    UPDATE Master.City SET CityName = N'Renamed by us' WHERE CityId = 900001;`);
  await client.load();
  expect(await counts()).toEqual(LOADED);
  expect(await select('SELECT CityName FROM Master.City WHERE CityId = 900001')).toEqual([
    { CityName: 'Renamed by us' },
  ]);
});

test.each([
  [
    'a state',
    "UPDATE ClientFixture.State SET LGDStateCode = 999, StateCode = 'ZZ9' WHERE StateCode = 'MH'",
    /Master\.State has other ids/,
  ],
  ['the country', "UPDATE ClientFixture.Country SET ISOAlpha2Code = 'ZQ'", /Master\.Country has other ids/],
])('refuses, writing nothing, when %s has another id here', async (_, change, message) => {
  await db.query(change);
  await expect(client.load()).rejects.toThrow(message);
  expect(await counts()).toEqual(NOTHING);
});

test('a state whose own code was changed here is still the same state', async () => {
  // An older test database has states without the government's code: set it for this test.
  const [mh] = await select("SELECT StateId, LGDStateCode FROM Master.State WHERE StateCode = 'MH'");
  const setCode = (code) =>
    db.query('UPDATE Master.State SET LGDStateCode = :code WHERE StateId = :id', {
      replacements: { code, id: mh.StateId },
    });
  await setCode(27);
  try {
    await db.query(
      "UPDATE ClientFixture.State SET StateCode = 'ZZ9', LGDStateCode = 27 WHERE StateCode = 'MH'",
    );
    await client.load();
    expect(await counts()).toEqual(LOADED);
  } finally {
    await setCode(mh.LGDStateCode);
  }
});

describe('a city added here before the load', () => {
  const addCity = (column, value) =>
    db.query(
      `SET IDENTITY_INSERT Master.City ON;
       INSERT INTO Master.City (CityId, StateId, CityName, LGDLocalBodyCode, CityCode, CreatedBy)
       SELECT 950001, StateId, N'Fixture Nagar', :lgd, :code, 0 FROM Master.State WHERE StateCode = 'MH';
       SET IDENTITY_INSERT Master.City OFF;`,
      { replacements: { lgd: null, code: null, [column]: value } },
    );

  test.each([
    ['LGD code', 'lgd', 99000001],
    ['city code', 'code', 'FIXTURE1'],
  ])('with the %s of one of theirs: refuses, writing nothing', async (_, column, value) => {
    await db.query("UPDATE ClientFixture.City SET CityCode = 'FIXTURE1' WHERE CityId = 900001");
    await addCity(column, value);
    await expect(client.load()).rejects.toThrow(
      /City 950001 here has the LGD code or city code of city 900001/,
    );
    expect(await counts()).toEqual({ ...NOTHING, City: 1 });
  });

  test('with only the same name: loads', async () => {
    await addCity('lgd', null);
    await client.load();
    expect(await counts()).toEqual({ ...LOADED, City: 2 });
  });
});

test('refuses, writing nothing, when we hold a different row under one of the ids', async () => {
  await client.load();
  await db.query(`DELETE FROM Master.VillagePostalCodeMapping WHERE VillagePostalCodeMappingId = 900001;
    UPDATE ClientFixture.Village SET LGDVillageCode = 990000009 WHERE VillageId = 960001;`);
  await expect(client.load()).rejects.toThrow(/Master\.Village holds different rows/);
  expect((await counts()).VillagePostalCodeMapping).toBe(0);
});
