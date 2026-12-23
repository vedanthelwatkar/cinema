'use strict';
const { createTaxProvider, calculate } = require('../src');

const input = { sellingPricePaise: 15000 };
const part = (code, amountPaise) => ({ code, amountPaise });
const GOOD = [part('CGST', 1144), part('SGST', 1144), part('NET', 12712)];
const result = (over = {}) => ({
  grossPaise: 15000,
  parts: GOOD,
  rebatePaise: 0,
  receivablePaise: 15000,
  ...over,
});
const from = (over) => createTaxProvider({ procedure: async () => result(over) }).breakup({}, input);

test('the procedure wins over the in-house engine; NET is split off, the rebate carried', async () => {
  const inHouse = jest.fn();
  const answer = result({ rebatePaise: 1144, receivablePaise: 13856 });
  const p = createTaxProvider({ procedure: async () => answer, inHouse });
  expect(p.kind).toBe('PROCEDURE');
  expect(await p.breakup({}, input)).toEqual({
    provider: 'PROCEDURE',
    sellingPricePaise: 15000,
    components: GOOD.slice(0, 2),
    netTicketPaise: 12712,
    roundingPaise: 0,
    rebatePaise: 1144,
    receivablePaise: 13856,
  });
  expect(inHouse).not.toHaveBeenCalled();
});

test.each([
  [12711, 1],
  [12713, -1],
])('a paisa of rounding goes on NET (%s → 12712)', async (net, roundingPaise) => {
  const out = await from({ parts: [GOOD[0], GOOD[1], part('NET', net)] });
  expect(out).toMatchObject({ netTicketPaise: 12712, roundingPaise });
});

test('the allowance is half the parts above zero: 2 paise for 5 parts, 1 for 3 (zeros do not count)', async () => {
  const five = [part('CGST', 1144), part('SGST', 1144), part('SERVICE_CHARGE', 100), part('LBET', 100)];
  expect((await from({ parts: [...five, part('NET', 12510)] })).roundingPaise).toBe(2);
  await expect(from({ parts: [...five, part('NET', 12509)] })).rejects.toMatchObject({
    code: 'BAD_TAX_RESULT',
  });
  const zeros = [part('TMC', 0), part('CESS', 0), part('LBET', 0)];
  await expect(from({ parts: [...GOOD.slice(0, 2), ...zeros, part('NET', 12710)] })).rejects.toMatchObject({
    code: 'BAD_TAX_RESULT',
  });
});

test.each([
  ['a missing amount', { parts: [part('CGST', null), part('NET', 15000)] }],
  ['no parts', { parts: [] }],
  ['no NET', { parts: [part('CGST', 15000)] }],
  ['two paise short', { parts: [GOOD[0], GOOD[1], part('NET', 12710)] }],
  [
    'rounding that would make NET negative',
    { parts: [part('CGST', 7501), part('SGST', 7500), part('NET', 0)] },
  ],
  ['a repeated part', { parts: [GOOD[0], GOOD[0], part('NET', 12712)] }],
  ['a negative part', { parts: [part('CGST', -1), part('NET', 15001)] }],
  ['a fraction', { parts: [part('CGST', 0.5), part('NET', 14999.5)] }],
  ['a blank code', { parts: [part('', 0), part('NET', 15000)] }],
  ['another price', { grossPaise: 14999 }],
  ['a missing rebate', { rebatePaise: null }],
  ['a rebate above the price', { rebatePaise: 15001, receivablePaise: -1 }],
  ['a receivable that ignores the rebate', { rebatePaise: 100 }],
])('refuses %s', async (_, over) => {
  await expect(from(over)).rejects.toMatchObject({ code: 'BAD_TAX_RESULT' });
});

test("the procedure's refusal of a ticket becomes a TaxError; a fault stays what it is", async () => {
  const failing = (err) =>
    createTaxProvider({
      procedure: async () => {
        throw err;
      },
    }).breakup({}, input);
  const refusal = Object.assign(new Error('no rate'), { taxRefusal: 'TAX_RATE_NOT_FOUND' });
  await expect(failing(refusal)).rejects.toMatchObject({ name: 'TaxError', code: 'TAX_RATE_NOT_FOUND' });
  const fault = new Error('connection lost');
  await expect(failing(fault)).rejects.toBe(fault);
});

test('in-house: every part listed, adding up to the price, with and without LBET', async () => {
  const india = { slabs: [{ fromPaise: 0, toPaise: null, cgstBp: 900, sgstBp: 900 }] };
  const state = {
    components: [{ componentType: 'SERVICE_CHARGE', amountPaise: 900, amountBasis: 'GROSS' }],
    lbet: { enabled: true, rateMode: 'FIXED', fixedRateBp: 850, method: 'INCLUSIVE' },
  };
  for (const s of [state, null]) {
    const inHouse = async () =>
      calculate({ ...input, filmType: 'OTHERS', languageId: null, india, state: s });
    const out = await createTaxProvider({ inHouse }).breakup({}, input);
    expect(out).toMatchObject({
      provider: 'IN_HOUSE',
      roundingPaise: 0,
      rebatePaise: null,
      receivablePaise: null,
    });
    expect(out.components.some((c) => c.code === 'LBET')).toBe(s !== null);
    expect(out.components.reduce((n, c) => n + c.amountPaise, out.netTicketPaise)).toBe(15000);
  }
});

test('no source: refused, never a guess', async () => {
  const p = createTaxProvider({});
  expect(p.kind).toBe('NONE');
  await expect(p.breakup({}, input)).rejects.toMatchObject({ code: 'TAX_NOT_CONFIGURED' });
});
