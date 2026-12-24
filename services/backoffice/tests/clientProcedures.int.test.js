'use strict';
// The client-procedure adapter against real SQL Server, called as the app login by name from env.
// Tax (D104): the client's own dbo.Calculate_Movie_Tax over made-up rates, marked TEST and removed
// afterwards. Rebate correction (D86): a fake created by the migration login, inside the save's
// transaction, under RLS (it filters by movie only, so a leak across tenants would show in the count).
const request = require('supertest');
const { closeDb, withTransaction } = require('@cbp/db');
const { createClientProcedures } = require('../../../packages/db/src/clientProcedures');
const { createTaxProvider } = require('@cbp/tax');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { setup, sql } = require('./intSetup');

const TAX = 'dbo.Calculate_Movie_Tax';
const REBATE = 'dbo.FakeRebateForTests';
const as = (auth, req) => req.set('Authorization', auth);
let migrator;
let app;
let A;
let B;
let geo;
let movie;
let cinemas;
let cinemaB;
let links;
let languages;

// Made-up rates, not the client's. 27: a Marathi service charge. 33: LBET per language, TMC and CESS.
// 37: none. No row for 105.01 to 117.99. Dates open-ended the way the procedure reads them (19990101).
const TEST_RATES = `DELETE dbo.State_Tax_Master WHERE State_Name = 'TEST';
  INSERT INTO dbo.State_Tax_Master (ID, State_Code, State_Name, Price_From, Price_To, CGST, CGST_TYPE, SGST, SGST_TYPE,
      SC_Nett, SC_TYPE, REBATE_ON_SGST, REBATE_TYPE, Marathi_SC_Nett, Marathi_SC_TYPE, LBET_OT, LBET_OT_TYPE,
      LBET_EN, LBET_EN_TYPE, LBET_TM, LBET_TM_TYPE, TMC, TMC_TYPE, CESS, CESS_TYPE, Effective_DateFrom, Effective_DateTo)
  SELECT 900000 + n, code, 'TEST', lo, hi, 5, 'P', 5, 'P', 3.37, 'F', -5, 'P', 1.11, 'F', lbet, 'P', lbet * 2, 'P', lbet / 2, 'P',
         tmc, 'F', tmc, 'F', '20200101', '19990101'
    FROM (VALUES (1, '27', 0, 105, 0, 0), (2, '27', 118, 99999, 0, 0),
                 (3, '33', 0, 105, 10, 1.13), (4, '33', 118, 99999, 10, 1.13)) v (n, code, lo, hi, lbet, tmc);`;

beforeAll(async () => {
  migrator = migratorSequelize();
  await migrator.query(`CREATE OR ALTER PROCEDURE dbo.FakeRebateForTests @TenantId INT, @MovieId INT, @RequestedBy INT AS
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
    `SELECT (SELECT TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId,
            (SELECT StateId FROM Master.State WHERE GSTStateCode = '27') AS StateId,
            (SELECT TOP 1 Id FROM dbo.CensorRating WHERE IsActive = 1 ORDER BY Id) AS CensorRatingId`,
  );
  await migrator.query(TEST_RATES);
  const states = await sql(
    `SELECT s.GSTStateCode AS gst, s.StateId, MIN(c.CityId) AS CityId
       FROM Master.State s JOIN Master.City c ON c.StateId = s.StateId AND c.IsActive = 1
      WHERE s.GSTStateCode IN ('27', '33', '37') GROUP BY s.GSTStateCode, s.StateId`,
  );
  const newCompany = async (tenant) => {
    const co = await as(tenant.auth, request(app).post('/api/admin/masters/companies')).send({
      name: 'Proc Co',
      shortName: 'Proc',
      companyType: 'PRIVATE_LIMITED',
      pan: 'PROCO1234P',
    });
    expect(co.status).toBe(201);
    return co.body.id;
  };
  const newCinema = async (tenant, companyId, s) => {
    const cinema = await as(tenant.auth, request(app).post('/api/admin/cinemas')).send({
      companyId,
      code: `PROC${s.gst}`,
      name: `Proc Cinema ${s.gst}`,
      stateId: s.StateId,
      cityId: s.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    });
    expect(cinema.status).toBe(201);
    return cinema.body.id;
  };
  const companyA = await newCompany(A);
  cinemas = {};
  for (const s of states) cinemas[s.gst] = await newCinema(A, companyA, s);
  cinemaB = await newCinema(
    B,
    await newCompany(B),
    states.find((s) => s.gst === '27'),
  );
  languages = Object.fromEntries(
    (await sql("SELECT Id, Code FROM dbo.Language WHERE Code IN ('en', 'ta', 'mr', 'hi')")).map((l) => [
      l.Code,
      l.Id,
    ]),
  );
  [links] = await sql(
    `SELECT (SELECT TOP 1 Id FROM dbo.Genre WHERE IsActive = 1 ORDER BY Id) AS genreId,
            (SELECT TOP 1 Id FROM dbo.MovieFormat WHERE IsActive = 1 ORDER BY Id) AS movieFormatId`,
  );
  movie = await newMovie(A);
});
afterAll(async () => {
  await migrator.query('DROP PROCEDURE IF EXISTS dbo.FakeRebateForTests;');
  await migrator.query("DELETE dbo.State_Tax_Master WHERE State_Name = 'TEST';");
  await migrator.close();
  await closeDb();
});

/** A film in all the test's languages. */
async function newMovie(tenant, code = 'PROC1') {
  const res = await as(tenant.auth, request(app).post('/api/admin/movies')).send({
    code,
    title: 'Procedure Film',
    durationMinutes: 120,
    censorRatingId: geo.CensorRatingId,
    releaseDate: '2027-01-15',
    filmType: 'OTHERS',
  });
  expect(res.status).toBe(201);
  const tab = await as(tenant.auth, request(app).put(`/api/admin/movies/${res.body.id}/classification`)).send(
    {
      rowVersion: res.body.rowVersion,
      languageIds: Object.values(languages),
      genreIds: [links.genreId],
      movieFormatIds: [links.movieFormatId],
      soundFormatIds: [],
    },
  );
  expect(tab.status).toBe(200);
  return { ...res.body, rowVersion: tab.body.rowVersion };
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

describe("tax breakup from the client's procedure (D104)", () => {
  const breakup = (gst, over = {}, tenant = A) =>
    as(tenant.auth, request(app).post('/api/admin/tax/breakup')).send({
      cinemaId: cinemas[gst],
      movieId: movie.id,
      languageId: languages.hi,
      sellingPricePaise: 15000,
      showAtUtc: '2027-01-10T18:30:00+05:30',
      ...over,
    });
  const amounts = (res) => {
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    const c = Object.fromEntries(res.body.components.map((x) => [x.code, x.amountPaise]));
    expect(Object.values(c).reduce((n, x) => n + x, res.body.netTicketPaise)).toBe(
      res.body.sellingPricePaise,
    );
    return { ...c, NET: res.body.netTicketPaise };
  };
  const refused = async (res, status, reason) => {
    const r = await res;
    expect([r.status, r.body.error.details?.reason]).toEqual([status, reason]);
    return r;
  };

  test('every part in paise, per state and language; another company is refused', async () => {
    const res = await breakup('27');
    expect(res.body).toEqual({
      provider: 'PROCEDURE',
      sellingPricePaise: 15000,
      components: [
        { code: 'CGST', amountPaise: 682 },
        { code: 'SGST', amountPaise: 682 },
        { code: 'SERVICE_CHARGE', amountPaise: 337 },
        { code: 'TMC', amountPaise: 0 },
        { code: 'CESS', amountPaise: 0 },
        { code: 'LBET', amountPaise: 0 },
      ],
      netTicketPaise: 13299,
      roundingPaise: 0,
      taxableBasePaise: 13636,
      rebatePaise: 0,
      receivablePaise: 15000,
    });
    expect(amounts(await breakup('27', { languageId: languages.mr })).SERVICE_CHARGE).toBe(111);
    const lbet = {};
    for (const code of ['hi', 'en', 'ta', 'mr'])
      lbet[code] = amounts(await breakup('33', { languageId: languages[code] })).LBET;
    // base 134.31, less the 3.37 charge = 130.94, of which 10 / 20 / 5 % on net; Marathi outside
    // Maharashtra is taxed as any other language
    expect(lbet).toEqual({ hi: 1190, en: 2182, ta: 624, mr: 1190 });
    expect((await breakup('27', {}, B)).status).toBe(400);
    const theirs = await breakup('27', { cinemaId: cinemaB }, B); // B's own cinema, A's film
    expect(theirs.status).toBe(400);
    expect(theirs.body.error.details).toEqual([
      expect.objectContaining({ path: 'body.movieId', type: 'ref.invalid' }),
    ]);
    const [telugu] = await sql("SELECT Id FROM dbo.Language WHERE Code = 'te'");
    const wrong = await breakup('27', { languageId: telugu.Id });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details[0]).toMatchObject({ path: 'body.languageId', type: 'ref.invalid' });
  });

  test("the procedure's own rounding lands on the net price", async () => {
    let rounded = 0;
    for (const sellingPricePaise of [5000, 9999, 10000, 12345, 20001]) {
      const res = await breakup('33', { sellingPricePaise });
      amounts(res);
      expect(Math.abs(res.body.roundingPaise)).toBeLessThanOrEqual(3);
      if (res.body.roundingPaise) rounded += 1;
    }
    expect(rounded).toBeGreaterThan(0);
  });

  test('any price that has a rate adds up exactly', async () => {
    const procedures = createClientProcedures({ TAX_PROCEDURE: TAX });
    const provider = createTaxProvider({ procedure: procedures.taxBreakup });
    const ctx = { tenantId: A.id };
    await withTransaction(ctx, async () => {
      for (let sellingPricePaise = 1000; sellingPricePaise < 30000; sellingPricePaise += 97) {
        if (sellingPricePaise > 10500 && sellingPricePaise < 11800) continue;
        const input = { gstStateCode: '33', languageCode: 'en', sellingPricePaise, rebateApplicable: true };
        const out = await provider.breakup(ctx, input);
        const parts = out.components.reduce((n, c) => n + c.amountPaise, out.netTicketPaise);
        expect([sellingPricePaise, parts, out.receivablePaise + out.rebatePaise]).toEqual([
          sellingPricePaise,
          sellingPricePaise,
          sellingPricePaise,
        ]);
      }
    });
  });

  test('no rate, a price too low, zero → 422, never a ticket without tax; a broken rate → 500', async () => {
    await refused(breakup('37'), 422, 'TAX_RATE_NOT_FOUND');
    await refused(breakup('27', { sellingPricePaise: 11000 }), 422, 'TAX_RATE_NOT_FOUND');
    await refused(breakup('33', { sellingPricePaise: 200 }), 422, 'PRICE_BELOW_CHARGES'); // 50006
    await refused(breakup('27', { sellingPricePaise: 300 }), 422, 'PRICE_BELOW_CHARGES'); // 50008
    await refused(breakup('27', { sellingPricePaise: 0 }), 422, 'PRICE_NOT_TAXABLE');
    const set = (text) => migrator.query(text);
    try {
      await set(
        "UPDATE dbo.State_Tax_Master SET SC_Nett = NULL WHERE State_Name = 'TEST' AND State_Code = '27'",
      );
      await refused(breakup('27'), 422, 'BAD_TAX_RESULT');
      await set(
        "UPDATE dbo.State_Tax_Master SET CGST = -200 WHERE State_Name = 'TEST' AND State_Code = '27'",
      );
      const broken = await refused(breakup('27'), 500, undefined);
      expect(JSON.stringify(broken.body)).not.toContain('Invalid percentage');
    } finally {
      await set(TEST_RATES);
    }
  });

  test("rebate: Y when the film has one for the state on the show's business date", async () => {
    const film = await newMovie(A, 'PROC2');
    const saved = await rebates(A, film, film.rowVersion, [{}], false); // 15 to 31 January 2027, Maharashtra
    expect(saved.status).toBe(200);
    const at = async (gst, showAtUtc) => {
      const res = await breakup(gst, { movieId: film.id, showAtUtc });
      const { NET } = amounts(res);
      return [NET, res.body.rebatePaise, res.body.receivablePaise];
    };
    expect(await at('27', '2027-01-15T18:30:00+05:30')).toEqual([13299, 682, 14318]);
    expect(await at('27', '2027-02-01T01:30:00+05:30')).toEqual([13299, 682, 14318]); // still 31 January's
    expect(await at('27', '2027-02-01T09:30:00+05:30')).toEqual([13299, 0, 15000]);
    expect((await at('33', '2027-01-20T18:30:00+05:30'))[1]).toBe(0);
  });
});
