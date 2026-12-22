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

const ticket = { cinemaId: 1, movieId: 2, sellingPricePaise: 15000, showAtUtc: '2027-01-01T13:30:00+05:30' };

test('the name and every value are bound; the SQL text never changes', async () => {
  query.mockResolvedValue([{ ComponentCode: 'NET ', AmountPaise: '15000' }]);
  expect(await createClientProcedures(env).taxBreakup(ctx, ticket)).toEqual([
    { code: 'NET', amountPaise: 15000 },
  ]);
  const [sql, { bind }] = query.mock.calls[0];
  expect(sql).toMatch(/^EXEC \$procedure @TenantId = \$tenantId/);
  expect(sql).not.toContain('dbo.T');
  expect(bind).toEqual({
    procedure: 'dbo.T',
    tenantId: 10,
    cinemaId: 1,
    movieId: 2,
    languageId: null,
    sellingPricePaise: 15000,
    showAtUtc: '2027-01-01T08:00:00.000',
    saleAtUtc: '2027-01-01T08:00:00.000',
  });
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
