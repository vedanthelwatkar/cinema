'use strict';
// The show's tax facts are read once, then every price is one procedure call. How they map to HTTP errors:
// services/backoffice/tests/tax.routes.test.js; the real procedure: clientProcedures.int.test.js there.
const mockFind = {};
jest.mock('@cbp/db', () => {
  const finder = (name) => ({
    findOne: jest.fn(async () => mockFind[name] ?? null),
    findAll: jest.fn(async () => mockFind[name] ?? []),
  });
  const names = ['Cinema', 'Movie', 'MovieLanguage', 'MovieRebate', 'State', 'TimeZone', 'Language'];
  const models = Object.fromEntries(names.map((n) => [n, finder(n)]));
  return {
    getModels: () => models,
    withTenant: (ctx, where) => ({ TenantId: ctx.tenantId, ...where }),
    inCinemaScope: (ctx, id) => ctx.cinemaIds === null || ctx.cinemaIds.includes(id),
    Op: jest.requireActual('sequelize').Op,
  };
});
const { getModels } = require('@cbp/db');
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
  Object.values(getModels()).reduce(
    (n, m) => n + m.findOne.mock.calls.length + m.findAll.mock.calls.length,
    0,
  );
const problems = (input, c = ctx) =>
  tax.showFacts(c, input).then(
    () => null,
    (err) => [err.code, ...(err.details?.fields ?? []).map((f) => `${f.field}:${f.problem}`)],
  );

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockFind, {
    Cinema: { Id: 1, StateId: 18, TimeZoneId: 3, BusinessDayStartHour: 6 },
    Movie: { Id: 7 },
    MovieLanguage: [{ LanguageId: 2 }],
    MovieRebate: null,
    State: { Id: 18, GstStateCode: '32' },
    TimeZone: { Id: 3, IanaName: 'Asia/Kolkata' },
    Language: { Id: 2, Code: 'hi' },
  });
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
  expect(queries()).toBe(7);
  for (const price of [10000, 15000, 20000])
    expect(await tax.breakup(ctx, facts, price)).toMatchObject({
      sellingPricePaise: price,
      netTicketPaise: price - 100,
    });
  expect(queries()).toBe(7);
  expect(taxBreakup).toHaveBeenCalledTimes(3);
  expect(taxBreakup.mock.calls[2][1]).toEqual({
    gstStateCode: '32',
    languageCode: 'hi',
    rebateApplicable: false,
    sellingPricePaise: 20000,
  });
});

test('every wrong input is named; a cinema outside the scope counts as not found', async () => {
  const outside = { ...ctx, cinemaIds: [2] };
  expect(await problems(show, outside)).toEqual(['TAX_INPUT_INVALID', 'cinemaId:NOT_FOUND']);
  mockFind.MovieLanguage = [];
  expect(await problems(show, outside)).toEqual([
    'TAX_INPUT_INVALID',
    'cinemaId:NOT_FOUND',
    'languageId:NOT_OF_FILM',
  ]);
  const open = { ...show, languageId: null };
  expect(await problems(open)).toEqual(['TAX_INPUT_INVALID', 'languageId:NO_LANGUAGE']);
  mockFind.MovieLanguage = [{ LanguageId: 2 }, { LanguageId: 3 }];
  expect(await problems(open)).toEqual(['TAX_INPUT_INVALID', 'languageId:SEVERAL_LANGUAGES']);
  mockFind.Movie = null;
  expect(await problems(show)).toEqual(['TAX_INPUT_INVALID', 'movieId:NOT_FOUND']);
});

test('a state without a GST code, and a procedure that is not connected, are refused', async () => {
  mockFind.State = { Id: 18, GstStateCode: null };
  expect(await problems(show)).toEqual(['TAX_STATE_CODE_MISSING']);
  const off = createTicketTax({ hasTax: false });
  await expect(off.showFacts(ctx, show)).rejects.toMatchObject({ code: 'TAX_NOT_CONFIGURED' });
});
