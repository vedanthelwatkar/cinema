'use strict';
// The show's tax facts are read once, then every price is one procedure call. How they map to HTTP errors:
// services/backoffice/tests/tax.routes.test.js; the real procedure: clientProcedures.int.test.js there.
const mockFind = {};
jest.mock('@cbp/db', () => {
  const finder = (name) => ({
    findOne: jest.fn(async () => mockFind[name] ?? null),
    findAll: jest.fn(async () => mockFind[name] ?? []),
  });
  const models = { MovieRebate: finder('MovieRebate') };
  const query = jest.fn(async () => [mockFind.facts]);
  return {
    getModels: () => models,
    getSequelize: () => ({ query }),
    QueryTypes: { SELECT: 'SELECT' },
    withTenant: (ctx, where) => ({ TenantId: ctx.tenantId, ...where }),
    inCinemaScope: (ctx, id) => ctx.cinemaIds === null || ctx.cinemaIds.includes(id),
    Op: jest.requireActual('sequelize').Op,
  };
});
const { getModels, getSequelize } = require('@cbp/db');
const { createTicketTax } = require('../src/ticketTax');

const ctx = { tenantId: 10, cinemaIds: null };
const show = { cinemaId: 1, movieId: 7, languageId: 2, showAtUtc: '2027-01-14T20:00:00Z' }; // 01:30 on the 15th
const taxBreakup = jest.fn(async (_ctx, { sellingPricePaise: p }) => ({
  grossPaise: p,
  taxableBasePaise: p - 100,
  parts: [
    { code: 'CGST', amountPaise: 100 },
    { code: 'NET', amountPaise: p - 100 },
  ],
  rebatePaise: 0,
  receivablePaise: p,
}));
const tax = createTicketTax({ hasTax: true, taxBreakup });
const queries = () =>
  getSequelize().query.mock.calls.length + getModels().MovieRebate.findOne.mock.calls.length;
const problems = (input, c = ctx) =>
  tax.showFacts(c, input).then(
    () => null,
    (err) => [err.code, ...(err.details?.fields ?? []).map((f) => `${f.field}:${f.problem}`)],
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockFind.MovieRebate = null;
  mockFind.facts = {
    CinemaId: 1,
    StateId: 18,
    BusinessDayStartHour: 6,
    GstStateCode: '32',
    IanaName: 'Asia/Kolkata',
    MovieId: 7,
    Languages: 1,
    LanguageId: 2,
    LanguageCode: 'hi',
  };
});

test('facts once per show, then one procedure call and no query per price', async () => {
  const facts = await tax.showFacts(ctx, show);
  expect(facts).toEqual({
    cinemaId: 1,
    movieId: 7,
    languageId: 2,
    languageCode: 'hi',
    gstStateCode: '32',
    showDate: '2027-01-14',
    rebateApplicable: false,
  });
  expect(queries()).toBe(2);
  for (const price of [10000, 15000, 20000])
    expect(await tax.breakup(ctx, facts, price)).toMatchObject({
      sellingPricePaise: price,
      netTicketPaise: price - 100,
    });
  expect(queries()).toBe(2);
  expect(taxBreakup).toHaveBeenCalledTimes(3);
  expect(taxBreakup.mock.calls[2][1]).toEqual({
    gstStateCode: '32',
    languageCode: 'hi',
    rebateApplicable: false,
    sellingPricePaise: 20000,
  });
});

test("a saved show is taxed on its own business date, whatever the cinema's day start is now", async () => {
  const { showAtUtc, ...saved } = show;
  const facts = await tax.showFacts(ctx, { ...saved, businessDate: '2027-01-13' });
  expect([showAtUtc, facts.showDate]).toEqual(['2027-01-14T20:00:00Z', '2027-01-13']);
});

test('every wrong input is named; a cinema outside the scope is never looked up', async () => {
  const outside = { ...ctx, cinemaIds: [2] };
  mockFind.facts.CinemaId = null;
  expect(await problems(show, outside)).toEqual(['TAX_INPUT_INVALID', 'cinemaId:NOT_FOUND']);
  expect(getSequelize().query.mock.calls[0][1].bind).toEqual({
    tenantId: 10,
    cinemaId: null,
    movieId: 7,
    languageId: 2,
  });
  mockFind.facts.Languages = 0;
  expect(await problems(show, outside)).toEqual([
    'TAX_INPUT_INVALID',
    'cinemaId:NOT_FOUND',
    'languageId:NOT_OF_FILM',
  ]);
  mockFind.facts.CinemaId = 1;
  const open = { ...show, languageId: null };
  expect(await problems(open)).toEqual(['TAX_INPUT_INVALID', 'languageId:NO_LANGUAGE']);
  mockFind.facts.Languages = 2;
  expect(await problems(open)).toEqual(['TAX_INPUT_INVALID', 'languageId:SEVERAL_LANGUAGES']);
  mockFind.facts.MovieId = null;
  expect(await problems(show)).toEqual(['TAX_INPUT_INVALID', 'movieId:NOT_FOUND']);
});

test('a state without a GST code, and a procedure that is not connected, are refused', async () => {
  mockFind.facts.GstStateCode = null;
  expect(await problems(show)).toEqual(['TAX_STATE_CODE_MISSING']);
  const off = createTicketTax({ hasTax: false });
  await expect(off.showFacts(ctx, show)).rejects.toMatchObject({ code: 'TAX_NOT_CONFIGURED' });
});
