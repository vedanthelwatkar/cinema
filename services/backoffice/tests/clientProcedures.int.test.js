'use strict';
// The client-procedure adapter against real SQL Server, with fake procedures created by the
// migration login (D86): called as the app login by name from env, inside the save's transaction,
// under RLS (the fakes filter by movie only, so a leak across tenants would show in the count).
const request = require('supertest');
const { closeDb } = require('@cbp/db');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { suffix } = require('../../../scripts/integration/fixtures');
const { setup, sql } = require('./intSetup');

const id = suffix().replace(/\W/g, '');
const TAX = `dbo.FakeTax_${id}`;
const REBATE = `dbo.FakeRebate_${id}`;
const as = (auth, req) => req.set('Authorization', auth);
let migrator;
let app;
let A;
let B;
let geo;
let movie;
let cinemaId;

beforeAll(async () => {
  migrator = migratorSequelize();
  await migrator.query(`CREATE PROCEDURE ${TAX} @TenantId INT, @CinemaId INT, @MovieId INT, @LanguageId INT,
      @SellingPricePaise BIGINT, @ShowAtUtc DATETIME2(3), @SaleAtUtc DATETIME2(3) AS
    BEGIN SET NOCOUNT ON;
      SELECT 'CGST' AS ComponentCode, CAST(@SellingPricePaise / 10 AS BIGINT) AS AmountPaise
      UNION ALL SELECT 'SHOW_HOUR', CAST(DATEPART(HOUR, @ShowAtUtc) AS BIGINT)
      UNION ALL SELECT 'NET', @SellingPricePaise - @SellingPricePaise / 10 - DATEPART(HOUR, @ShowAtUtc);
    END`);
  await migrator.query(`CREATE PROCEDURE ${REBATE} @TenantId INT, @MovieId INT, @RequestedBy INT AS
    BEGIN SET NOCOUNT ON;
      IF EXISTS (SELECT 1 FROM dbo.MovieRebate WHERE MovieId = @MovieId AND Remarks = N'FAIL')
        THROW 50001, 'refused by the fake', 1;
      SELECT COUNT(*) AS CorrectedBookings FROM dbo.MovieRebate;
    END`);
  ({
    app,
    tenants: [A, B],
  } = await setup(2, { TAX_PROCEDURE: TAX, REBATE_PROCEDURE: REBATE }));
  [geo] = await sql(
    `SELECT TOP 1 c.Id AS CityId, c.StateId, (SELECT TOP 1 Id FROM dbo.TimeZone WHERE IanaName = 'Asia/Kolkata') AS TimeZoneId,
            (SELECT TOP 1 Id FROM dbo.CensorRating WHERE IsActive = 1 ORDER BY Id) AS CensorRatingId
       FROM dbo.City c JOIN dbo.State s ON s.Id = c.StateId WHERE c.IsActive = 1 AND s.IsActive = 1 ORDER BY c.Id`,
  );
  movie = await newMovie(A);
  const co = await as(A.auth, request(app).post('/api/admin/masters/companies')).send({
    name: 'Proc Co',
    shortName: 'Proc',
    companyType: 'PRIVATE_LIMITED',
    pan: 'PROCO1234P',
  });
  const cinema = await as(A.auth, request(app).post('/api/admin/cinemas')).send({
    companyId: co.body.id,
    code: 'PROC',
    name: 'Proc Cinema',
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
  expect(cinema.status).toBe(201);
  cinemaId = cinema.body.id;
});
afterAll(async () => {
  await migrator.query(`DROP PROCEDURE IF EXISTS ${TAX}; DROP PROCEDURE IF EXISTS ${REBATE};`);
  await migrator.close();
  await closeDb();
});

async function newMovie(tenant) {
  const res = await as(tenant.auth, request(app).post('/api/admin/movies')).send({
    code: 'PROC1',
    title: 'Procedure Film',
    durationMinutes: 120,
    censorRatingId: geo.CensorRatingId,
    releaseDate: '2027-01-15',
    filmType: 'OTHERS',
  });
  expect(res.status).toBe(201);
  return res.body;
}
const rebates = (tenant, mv, rowVersion, items, correctPastBookings = true) =>
  as(tenant.auth, request(app).put(`/api/admin/movies/${mv.id}/rebates`)).send({
    rowVersion,
    items: items.map((i) => ({
      stateId: geo.StateId,
      benefitType: 'TAX_REBATE',
      rebateBp: 5000,
      fromDate: '2027-01-15',
      toDate: '2027-01-31',
      ...i,
    })),
    correctPastBookings,
  });

test('rebate save + correction: the procedure sees the new rows and only its tenant; a refusal rolls back both', async () => {
  const other = await newMovie(B);
  expect((await rebates(B, other, other.rowVersion, [{}], false)).status).toBe(200);
  const ok = await rebates(A, movie, movie.rowVersion, [{}, { fromDate: '2027-02-01', toDate: null }]);
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ correctionAvailable: true, correctedBookings: 2 }); // not 3
  expect(ok.body.items[1]).toMatchObject({ fromDate: '2027-02-01', toDate: null, rebateBp: 5000 });

  const refused = await rebates(A, movie, ok.body.rowVersion, [{ remarks: 'FAIL' }]);
  expect(refused.status).toBe(500);
  expect(JSON.stringify(refused.body)).not.toContain('refused by the fake');
  const now = await as(A.auth, request(app).get(`/api/admin/movies/${movie.id}/rebates`));
  expect(now.body.items).toEqual(ok.body.items);
  expect(now.body.rowVersion).toBe(ok.body.rowVersion);
  expect((await as(B.auth, request(app).get(`/api/admin/movies/${movie.id}/rebates`))).status).toBe(404);
});

test('tax breakup: BIGINT paise, a null language and UTC times survive the call', async () => {
  const body = {
    cinemaId,
    movieId: movie.id,
    sellingPricePaise: 15000,
    showAtUtc: '2027-01-20T18:30:00+05:30',
  };
  const res = await as(A.auth, request(app).post('/api/admin/tax/breakup')).send(body);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    provider: 'PROCEDURE',
    sellingPricePaise: 15000,
    components: [
      { code: 'CGST', amountPaise: 1500 },
      { code: 'SHOW_HOUR', amountPaise: 13 },
    ],
    netTicketPaise: 13487,
  });
  expect((await as(B.auth, request(app).post('/api/admin/tax/breakup')).send(body)).status).toBe(400);
});
