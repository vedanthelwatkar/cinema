'use strict';
// The adapter's own rules over a stubbed connection; real procedures: clientProcedures.int.test.js
// in services/backoffice.
jest.mock('../src/context', () => ({ currentTransaction: jest.fn(() => ({})) }));
const { currentTransaction } = require('../src/context');
const state = require('../src/state');
const { createClientProcedures } = require('../src/clientProcedures');

const ctx = { tenantId: 10, userId: 5 };
const env = { TAX_PROCEDURE: 'dbo.T', REBATE_PROCEDURE: 'dbo.R' };
const query = jest.fn();
beforeEach(() => {
  query.mockReset();
  state.set({ query }, null);
});
afterAll(() => state.set(null, null));

const ticket = {
  gstStateCode: '27',
  languageCode: 'hi',
  sellingPricePaise: 15005,
  rebateApplicable: false,
};
/** One result row, DECIMALs as the driver gives them. */
const row = (over = {}) => ({
  GrossAmount: 150.05,
  TaxableBase: 142.95,
  CGST: 7.15,
  SGST: 7.15,
  SC_Nett: 1.1,
  LBET: 0,
  TMC: 0,
  CESS: 0.29,
  NetAmount: 134.36,
  RebateAmount: 0,
  ReceivableAmount: 150.05,
  ...over,
});

test('tax: the name and every value are bound, the price goes as text; the SQL text never changes', async () => {
  query.mockResolvedValue([row()]);
  expect(await createClientProcedures(env).taxBreakup(ctx, ticket)).toEqual({
    grossPaise: 15005,
    taxableBasePaise: 14295,
    parts: [
      { code: 'CGST', amountPaise: 715 },
      { code: 'SGST', amountPaise: 715 },
      { code: 'SERVICE_CHARGE', amountPaise: 110 },
      { code: 'TMC', amountPaise: 0 },
      { code: 'CESS', amountPaise: 29 },
      { code: 'LBET', amountPaise: 0 },
      { code: 'NET', amountPaise: 13436 },
    ],
    rebatePaise: 0,
    receivablePaise: 15005,
  });
  const [sql, { bind }] = query.mock.calls[0];
  expect(sql).toMatch(/^EXEC \$procedure @StateCode = \$stateCode/);
  expect(sql).not.toContain('dbo.T');
  expect(bind).toEqual({
    procedure: 'dbo.T',
    stateCode: '27',
    movieLanguage: 'OT',
    grossAmount: '150.05',
    rebateApplicable: 'N',
  });
});

test.each([
  ['en', '33', 'EN'],
  ['EN', '27', 'EN'],
  ['ta', '27', 'TM'],
  ['mr', '27', 'MR'],
  ['mr', '30', 'OT'], // only Maharashtra has a Marathi rate
  ['te', '36', 'OT'],
  ['en-IN', '33', 'EN'],
  ['ENG', '33', 'EN'],
  ['tam', '33', 'TM'],
  ['ta_IN', '33', 'TM'],
  ['mar', '27', 'MR'],
  ['mr-IN', '27', 'MR'],
  ['mar', '33', 'OT'],
  ['enm', '33', 'OT'], // only whole codes count
  ['constructor', '33', 'OT'],
])('tax language: %s in state %s → %s', async (languageCode, gstStateCode, want) => {
  query.mockResolvedValue([row()]);
  await createClientProcedures(env).taxBreakup(ctx, { ...ticket, languageCode, gstStateCode });
  expect(query.mock.calls[0][1].bind.movieLanguage).toBe(want);
});

test.each([
  [5, '0.05'],
  [100, '1.00'],
  [10000000, '100000.00'],
])('%s paise is sent as %s; a rebate as Y', async (sellingPricePaise, text) => {
  query.mockResolvedValue([row()]);
  await createClientProcedures(env).taxBreakup(ctx, { ...ticket, sellingPricePaise, rebateApplicable: true });
  expect(query.mock.calls[0][1].bind).toMatchObject({ grossAmount: text, rebateApplicable: 'Y' });
});

test('amounts: exact at the float traps; NULL, a missing column or extra decimals → null', async () => {
  const p = createClientProcedures(env);
  for (const [value, want] of [
    [1.15, 115],
    [8.29, 829],
    [99999.99, 9999999],
    ['4.35', 435],
    [-1.5, -150],
    [null, null],
    [undefined, null],
    [1.005, null],
    ['1e3', null],
  ]) {
    query.mockResolvedValueOnce([row({ CGST: value })]);
    expect((await p.taxBreakup(ctx, ticket)).parts[0].amountPaise).toBe(want);
  }
});

test('tax: a refusal of the ticket is marked, any other error passes through, one row is required', async () => {
  const p = createClientProcedures(env);
  const thrown = (number) => Object.assign(new Error('from the procedure'), { original: { number } });
  for (const [number, taxRefusal] of [
    [50001, 'PRICE_NOT_TAXABLE'],
    [50004, 'TAX_RATE_NOT_FOUND'],
    [50006, 'PRICE_BELOW_CHARGES'],
    [50008, 'PRICE_BELOW_CHARGES'],
  ]) {
    query.mockRejectedValueOnce(thrown(number));
    await expect(p.taxBreakup(ctx, ticket)).rejects.toMatchObject({ taxRefusal });
  }
  for (const number of [50002, 50003, 50005, 50007, 1205]) {
    const err = thrown(number);
    query.mockRejectedValueOnce(err);
    await expect(p.taxBreakup(ctx, ticket)).rejects.toBe(err);
  }
  for (const rows of [[], [row(), row()]]) {
    query.mockResolvedValueOnce(rows);
    await expect(p.taxBreakup(ctx, ticket)).rejects.toThrow(/exactly one row/);
  }
});

test('unset name or no open transaction → refused before any query', async () => {
  const none = createClientProcedures({ TAX_PROCEDURE: '' });
  expect([none.hasTax, none.hasRebate]).toEqual([false, false]);
  await expect(none.taxBreakup(ctx, ticket)).rejects.toThrow(/not configured/);
  currentTransaction.mockReturnValueOnce(undefined);
  await expect(createClientProcedures(env).correctRebates(ctx, 2)).rejects.toThrow(/withTransaction/);
  expect(query).not.toHaveBeenCalled();
});

test('a rebate result that breaks the contract is refused', async () => {
  const p = createClientProcedures(env);
  query.mockResolvedValueOnce([{ CorrectedBookings: 3 }]);
  expect(await p.correctRebates(ctx, 2)).toBe(3);
  for (const rows of [[], [{}], [{ CorrectedBookings: -1 }], [{ CorrectedBookings: 1.5 }]]) {
    query.mockResolvedValueOnce(rows);
    await expect(p.correctRebates(ctx, 2)).rejects.toThrow(/procedure/i);
  }
});
