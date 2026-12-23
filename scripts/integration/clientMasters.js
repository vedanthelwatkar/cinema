'use strict';
// A tiny made-up copy of the client's address tables, and packages/db/scripts/load-client-masters.sql
// run against it. The real source is another database, read with sqlcmd; here it is a schema of the
// test database, so the same script text runs over the test connection.
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', '..', 'packages', 'db', 'scripts', 'load-client-masters.sql');
// Parent first. Fixture ids are 900001–999999: above the client's, below ours.
const TABLES = [
  'City',
  'District',
  'CityDistrictMapping',
  'PostalCode',
  'PostalArea',
  'Village',
  'PostalAreaMapping',
  'VillagePostalCodeMapping',
];
const PIN = '999901';

// 1 district with a city, 1 without; PIN 999901 has areas in both, one of them not reviewed.
const ROWS = `
DECLARE @state INT = (SELECT StateId FROM Master.State WHERE StateCode = 'MH');
DECLARE @country INT = (SELECT CountryId FROM Master.State WHERE StateId = @state);
DECLARE @at DATETIME2(3) = '2026-12-21T22:24:00';
INSERT INTO ClientFixture.City (CityId, StateId, CityName, LGDLocalBodyCode, IsMajorCity, AllowNewCinemaCreation, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, @state, N'Fixture Nagar', 99000001, 0, 1, 1, 7, @at);
INSERT INTO ClientFixture.District (DistrictId, StateId, DistrictName, LGDDistrictCode, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, @state, N'Fixture East', 99000001, 1, 7, @at), (900002, @state, N'Fixture West', NULL, 1, 7, @at);
INSERT INTO ClientFixture.CityDistrictMapping (CityDistrictMappingId, CityId, DistrictId, StateId, MappingSource, SourceReference, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, 900001, 900001, @state, 'LGD_COVERAGE', N'test', 1, 7, @at);
INSERT INTO ClientFixture.PostalCode (PostalCodeId, CountryId, PINCode, SourceCoverageStatus, VerificationStatus, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, @country, '${PIN}', 'BOTH_SOURCES', 'CROSS_CHECKED', 1, 7, @at),
         (900002, @country, '999902', 'LGD_ONLY_REVIEW', 'PENDING_REVIEW', 0, 7, @at);
INSERT INTO ClientFixture.PostalArea (PostalAreaId, PostalCodeId, AreaName, AreaNameKey, SourceRecordCount, VerificationStatus, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, 900001, N'Alpha', N'alpha', 1, 'VERIFIED', 1, 7, @at),
         (900002, 900001, N'Beta', N'beta', 1, 'VERIFIED', 1, 7, @at),
         (900003, 900001, N'Gamma', N'gamma', 1, 'PENDING_MAPPING', 0, 7, @at),
         (900004, 900002, N'Delta', N'delta', 1, 'VERIFIED', 1, 7, @at);
INSERT INTO ClientFixture.Village (VillageId, DistrictId, LGDVillageCode, VillageName, LGDSubDistrictCode, SubDistrictName, VillageCategory, VillageStatus, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, 900001, 990000001, N'Fixture Khurd', 1, N'Fixture', 'Rural', N'Inhabitant', 1, 7, @at),
         (960001, 900002, 990000002, N'Fixture Budruk', 1, N'Fixture', 'Rural', N'Inhabitant', 1, 7, @at);
INSERT INTO ClientFixture.PostalAreaMapping (PostalAreaMappingId, PostalAreaId, DistrictId, CityId, VillageId, MappingSource, VerificationStatus, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, 900001, 900001, 900001, NULL, 'TEST', 'CROSS_CHECKED', 1, 7, @at),
         (900002, 900002, 900002, NULL, 960001, 'TEST', 'CROSS_CHECKED', 1, 7, @at),
         (900003, 900003, 900001, 900001, NULL, 'TEST', 'PENDING_REVIEW', 0, 7, @at),
         (900004, 900004, 900001, 900001, NULL, 'TEST', 'VERIFIED', 1, 7, @at),
         (900005, 900002, 900001, 900001, NULL, 'TEST', 'PENDING_REVIEW', 0, 7, @at);
INSERT INTO ClientFixture.VillagePostalCodeMapping (VillagePostalCodeMappingId, VillageId, PostalCodeId, MappingSource, VerificationStatus, SourceSnapshotDate, IsActive, CreatedBy, CreatedAt)
  VALUES (900001, 960001, 900001, 'TEST', 'DISTRICT_CORROBORATED', '2026-12-01', 1, 7, @at);`;

/** @param {import('sequelize').Sequelize} db the migration login's connection */
function clientMasters(db) {
  /** Removes the loaded fixture rows and the made-up source. */
  async function clean() {
    for (const t of [...TABLES].reverse())
      // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static names from TABLES
      await db.query(`DELETE FROM Master.${t} WHERE ${t}Id BETWEEN 900001 AND 999999;`);
    for (const t of ['Country', 'State', ...TABLES])
      // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static names from TABLES
      await db.query(`DROP TABLE IF EXISTS ClientFixture.${t};`);
    await db.query('DROP SCHEMA IF EXISTS ClientFixture;');
  }

  /** The source: our countries and states (they carry the client's ids) and the rows above. */
  async function createSource() {
    await clean();
    await db.query('CREATE SCHEMA ClientFixture;');
    for (const t of ['Country', 'State', ...TABLES]) {
      const where = TABLES.includes(t) ? 'WHERE 1 = 0' : '';
      // The UNION leaves the identity property behind, so ids can be inserted.
      await db.query(
        // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static names from TABLES
        `SELECT * INTO ClientFixture.${t} FROM Master.${t} ${where} UNION ALL SELECT * FROM Master.${t} WHERE 1 = 0;`,
      );
    }
    await db.query(ROWS);
  }

  /** What `sqlcmd -v Source=... -i load-client-masters.sql` does, batch by batch. */
  async function load() {
    const text = fs
      .readFileSync(SCRIPT, 'utf8')
      .replace(/^:on error exit\r?$/m, '')
      .replaceAll('[$(Source)].Master.', 'ClientFixture.');
    if (text.includes('$(')) throw new Error('load-client-masters.sql has a variable the tests do not set');
    for (const batch of text.split(/^GO\r?$/m)) if (batch.trim()) await db.query(batch);
  }

  return { createSource, load, clean };
}

module.exports = { clientMasters, TABLES, PIN };
