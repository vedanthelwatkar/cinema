'use strict';
const { createTaxProvider, calculate } = require('../src');

const input = { sellingPricePaise: 15000 };
const fromRows = (rows) => createTaxProvider({ procedure: async () => rows }).breakup({}, input);
const GOOD = [
  { code: 'CGST', amountPaise: 1144 },
  { code: 'SGST', amountPaise: 1144 },
  { code: 'NET', amountPaise: 12712 },
];

test('the procedure wins over the in-house engine; NET is split off', async () => {
  const inHouse = jest.fn();
  const p = createTaxProvider({ procedure: async () => GOOD, inHouse });
  expect(p.kind).toBe('PROCEDURE');
  expect(await p.breakup({}, input)).toEqual({
    provider: 'PROCEDURE',
    sellingPricePaise: 15000,
    components: GOOD.slice(0, 2),
    netTicketPaise: 12712,
  });
  expect(inHouse).not.toHaveBeenCalled();
});

test.each([
  [
    'a missing amount',
    [
      { code: 'CGST', amountPaise: null },
      { code: 'NET', amountPaise: 15000 },
    ],
  ],
  ['no rows', []],
  ['no NET row', [{ code: 'CGST', amountPaise: 15000 }]],
  ['one paisa short', [GOOD[0], GOOD[1], { code: 'NET', amountPaise: 12711 }]],
  ['a repeated part', [GOOD[0], GOOD[0], { code: 'NET', amountPaise: 12712 }]],
  [
    'a negative part',
    [
      { code: 'CGST', amountPaise: -1 },
      { code: 'NET', amountPaise: 15001 },
    ],
  ],
  [
    'a fraction',
    [
      { code: 'CGST', amountPaise: 0.5 },
      { code: 'NET', amountPaise: 14999.5 },
    ],
  ],
  [
    'a blank code',
    [
      { code: '', amountPaise: 0 },
      { code: 'NET', amountPaise: 15000 },
    ],
  ],
])('refuses %s', async (_, rows) => {
  await expect(fromRows(rows)).rejects.toMatchObject({ code: 'BAD_TAX_RESULT' });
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
    expect(out.provider).toBe('IN_HOUSE');
    expect(out.components.some((c) => c.code === 'LBET')).toBe(s !== null);
    expect(out.components.reduce((n, c) => n + c.amountPaise, out.netTicketPaise)).toBe(15000);
  }
});

test('no source: refused, never a guess', async () => {
  const p = createTaxProvider({});
  expect(p.kind).toBe('NONE');
  await expect(p.breakup({}, input)).rejects.toMatchObject({ code: 'TAX_NOT_CONFIGURED' });
});
