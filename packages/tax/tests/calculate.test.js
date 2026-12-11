'use strict';
// Pure calculator tests (docs/tax-engine.md → Tests). The mockup numbers don't reconcile, so
// expected values here are hand-computed from the documented formulas; the client's worked
// examples become golden tests when they arrive (Q4).
const {
  calculate,
  selectPolicy,
  slabProblems,
  lbetProblems,
  showTaxAmount,
  TaxError,
  FILM_TYPES,
} = require('../src');

// GST per the spec, with the undecided ₹105.01–₹117.99 range filled in only where a test needs a
// complete table (the real rate is Q3; publishing is blocked without it).
const SPEC_SLABS = [
  { fromPaise: 0, toPaise: 10500, cgstBp: 250, sgstBp: 250 },
  { fromPaise: 11800, toPaise: null, cgstBp: 900, sgstBp: 900 },
];
const FULL_SLABS = [
  SPEC_SLABS[0],
  { fromPaise: 10501, toPaise: 11799, cgstBp: 600, sgstBp: 600 }, // test-only placeholder
  SPEC_SLABS[1],
];
const india = { id: 1, version: 4, slabs: FULL_SLABS };
const deductAll = { cgst: true, sgst: true, serviceCharge: true, tmc: true, cess: true };
const kerala = {
  id: 7,
  version: 2,
  components: [
    { type: 'SERVICE_CHARGE', amountPaise: 900, basis: 'GROSS', languageId: null },
    { type: 'TMC', amountPaise: 300, basis: 'NET', languageId: null },
    { type: 'CESS', amountPaise: 300, basis: 'NET', languageId: null },
  ],
  lbet: { enabled: true, rateMode: 'FIXED', fixedRateBp: 850, method: 'INCLUSIVE', deduct: deductAll },
};
const tamilNadu = {
  id: 9,
  version: 1,
  components: [
    { type: 'SERVICE_CHARGE', amountPaise: 500, basis: 'NET', languageId: null },
    { type: 'CESS', amountPaise: 200, basis: 'NET', languageId: null },
  ],
  lbet: {
    enabled: true,
    rateMode: 'BY_FILM_TYPE',
    method: 'INCLUSIVE',
    rates: { REGIONAL: 800, HOLLYWOOD: 1500, OTHERS: 1500 },
    deduct: { ...deductAll, cess: false },
  },
};

const sumParts = (b) =>
  b.gst.cgstPaise +
  b.gst.sgstPaise +
  b.components.reduce((s, c) => s + c.netPaise, 0) +
  b.lbet.amountPaise +
  b.netTicketPaise;

describe('GST only (no state policy)', () => {
  test.each([
    // price, cgstBp, cgst, sgst: gst = round(P·g/(10000+g)), cgst = round(gst/2)
    [10500, 250, 250, 250], // ₹105.00: top of the 5% slab; 10500·500/10500 = 500
    [10501, 600, 563, 562], // ₹105.01: first paisa of the placeholder slab
    [11799, 600, 632, 632], // ₹117.99
    [11800, 900, 900, 900], // ₹118.00: first paisa of the 18% slab; 11800·1800/11800 = 1800
    [15000, 900, 1144, 1144], // ₹150: 2288.13… → 2288
    [0, 250, 0, 0],
    [1, 250, 0, 0],
  ])('₹%p paise → CGST %p bp, %p + %p', (price, bp, cgst, sgst) => {
    const b = calculate({ sellingPricePaise: price, india });
    expect(b.gst).toEqual({ cgstBp: bp, sgstBp: bp, cgstPaise: cgst, sgstPaise: sgst });
    expect(b.lbet.applied).toBe(false);
    expect(b.components.every((c) => c.netPaise === 0 && c.grossPaise === 0)).toBe(true);
    expect(sumParts(b)).toBe(price);
    expect(b.policies).toEqual({ india: { id: 1, version: 4 }, state: null });
  });

  test('a price in the undecided range with the spec table → NO_GST_SLAB (never a guessed rate)', () => {
    expect(() => calculate({ sellingPricePaise: 11000, india: { slabs: SPEC_SLABS } })).toThrow(
      expect.objectContaining({ code: 'NO_GST_SLAB' }),
    );
  });

  test('an odd GST paisa goes to CGST; a 0% slab gives no GST', () => {
    const b = calculate({ sellingPricePaise: 10301, india });
    // 10301·500/10500 = 490.52 → 491; CGST round(245.5) = 246, SGST 245.
    expect(b.gst).toMatchObject({ cgstPaise: 246, sgstPaise: 245 });
    const zero = calculate({
      sellingPricePaise: 5000,
      india: { slabs: [{ fromPaise: 0, toPaise: null, cgstBp: 0, sgstBp: 0 }] },
    });
    expect(zero.gst.cgstPaise + zero.gst.sgstPaise).toBe(0);
    expect(zero.netTicketPaise).toBe(5000);
  });
});

describe('state components and LBET', () => {
  test('Kerala: GROSS service charge → net derived; NET TMC → gross derived; fixed LBET on the full deduction base', () => {
    const P = 20000; // ₹200, 18% slab
    const b = calculate({ sellingPricePaise: P, india, state: kerala, filmType: 'OTHERS' });
    // GST: 20000·1800/11800 = 3050.847 → 3051; CGST round(1525.5) = 1526, SGST 1525.
    expect(b.gst).toMatchObject({ cgstPaise: 1526, sgstPaise: 1525 });
    const sc = b.components.find((c) => c.type === 'SERVICE_CHARGE');
    expect(sc).toEqual({
      type: 'SERVICE_CHARGE',
      basis: 'GROSS',
      grossPaise: 900,
      netPaise: 763,
      gstPaise: 137,
    }); // 900/1.18 = 762.7
    const tmc = b.components.find((c) => c.type === 'TMC');
    expect(tmc).toEqual({ type: 'TMC', basis: 'NET', netPaise: 300, grossPaise: 354, gstPaise: 54 });
    // base = 20000 − 1526 − 1525 − 763 − 300 − 300 = 15586; LBET = 15586·850/10850 = 1221.0… → 1221
    expect(b.lbet).toEqual({
      applied: true,
      basePaise: 15586,
      rateBp: 850,
      amountPaise: 1221,
      method: 'INCLUSIVE',
    });
    expect(b.netTicketPaise).toBe(20000 - 1526 - 1525 - 763 - 300 - 300 - 1221);
    expect(sumParts(b)).toBe(P);
    expect(b.policies.state).toEqual({ id: 7, version: 2 });
  });

  test('Tamil Nadu: rate by film type; CESS not deducted from the base', () => {
    const P = 15000;
    const regional = calculate({ sellingPricePaise: P, india, state: tamilNadu, filmType: 'REGIONAL' });
    const hollywood = calculate({ sellingPricePaise: P, india, state: tamilNadu, filmType: 'HOLLYWOOD' });
    // base = 15000 − 1144 − 1144 − 500 (SC net) − 0 (no TMC) = 12212; CESS 200 stays in the base.
    expect(regional.lbet).toMatchObject({ basePaise: 12212, rateBp: 800, amountPaise: 905 }); // 12212·800/10800 = 904.6
    expect(hollywood.lbet).toMatchObject({ basePaise: 12212, rateBp: 1500, amountPaise: 1593 }); // 1592.9
    for (const b of [regional, hollywood]) expect(sumParts(b)).toBe(P);
    expect(() => calculate({ sellingPricePaise: P, india, state: tamilNadu })).toThrow(
      expect.objectContaining({ code: 'NO_FILM_TYPE' }),
    );
  });

  test('EXCLUSIVE LBET = base × rate / 10000; LBET off → nothing', () => {
    const state = { ...kerala, lbet: { ...kerala.lbet, method: 'EXCLUSIVE', fixedRateBp: 1000 } };
    const b = calculate({ sellingPricePaise: 20000, india, state });
    expect(b.lbet.amountPaise).toBe(1559); // 15586 × 10% = 1558.6
    const off = calculate({
      sellingPricePaise: 20000,
      india,
      state: { ...kerala, lbet: { enabled: false } },
    });
    expect(off.lbet).toEqual({ applied: false, basePaise: 0, rateBp: 0, amountPaise: 0, method: null });
  });

  test('language-specific component wins over the all-languages row', () => {
    const state = {
      components: [
        { type: 'SERVICE_CHARGE', amountPaise: 1000, basis: 'NET', languageId: null },
        { type: 'SERVICE_CHARGE', amountPaise: 400, basis: 'NET', languageId: 3 },
      ],
    };
    const sc = (languageId) =>
      calculate({ sellingPricePaise: 20000, india, state, languageId }).components.find(
        (c) => c.type === 'SERVICE_CHARGE',
      ).netPaise;
    expect(sc(3)).toBe(400);
    expect(sc(4)).toBe(1000);
    expect(sc(null)).toBe(1000);
  });

  test('charges larger than the price → PRICE_BELOW_CHARGES; bad inputs → errors', () => {
    const state = {
      components: [{ type: 'SERVICE_CHARGE', amountPaise: 5000, basis: 'NET', languageId: null }],
    };
    expect(() => calculate({ sellingPricePaise: 3000, india, state })).toThrow(
      expect.objectContaining({ code: 'PRICE_BELOW_CHARGES' }),
    );
    const lbetOnly = { components: state.components, lbet: kerala.lbet };
    expect(() => calculate({ sellingPricePaise: 3000, india, state: lbetOnly })).toThrow(TaxError);
    // A79: the negative LBET base is reported in paise under a *Paise key, like every amount.
    expect(() => calculate({ sellingPricePaise: 3000, india, state: lbetOnly })).toThrow(
      expect.objectContaining({ code: 'PRICE_BELOW_CHARGES', details: { basePaise: expect.any(Number) } }),
    );
    expect(() => calculate({ sellingPricePaise: 10.5, india })).toThrow(TypeError);
    expect(() => calculate({ sellingPricePaise: -1, india })).toThrow(
      expect.objectContaining({ code: 'BAD_PRICE' }),
    );
    expect(() => calculate({ sellingPricePaise: 100 })).toThrow(
      expect.objectContaining({ code: 'NO_INDIA_POLICY' }),
    );
    const broken = { ...kerala, lbet: { enabled: true, rateMode: 'FIXED', method: 'INCLUSIVE' } };
    expect(() => calculate({ sellingPricePaise: 20000, india, state: broken })).toThrow(
      expect.objectContaining({ code: 'LBET_INCOMPLETE' }),
    );
  });

  test('rounding mode comes from the India policy', () => {
    const P = 15000; // GST 2288.13…
    const down = calculate({ sellingPricePaise: P, india: { ...india, rounding: 'DOWN' } });
    const up = calculate({ sellingPricePaise: P, india: { ...india, rounding: 'UP' } });
    expect(down.gst.cgstPaise + down.gst.sgstPaise).toBe(2288);
    expect(up.gst.cgstPaise + up.gst.sgstPaise).toBe(2289);
    expect(up.rounding).toBe('UP');
  });

  test('every price from ₹0 to ₹500 in 37-paise steps, every state set-up and film type: parts sum to the price', () => {
    for (let P = 0; P <= 50000; P += 37)
      for (const state of [null, kerala, tamilNadu])
        for (const filmType of FILM_TYPES) {
          let b;
          try {
            b = calculate({ sellingPricePaise: P, india, state, filmType });
          } catch (e) {
            expect(e.code).toBe('PRICE_BELOW_CHARGES'); // cheap tickets can't carry fixed charges
            continue;
          }
          expect(sumParts(b)).toBe(P);
          expect(b.netTicketPaise).toBeGreaterThanOrEqual(0);
          expect(Math.abs(b.gst.cgstPaise - b.gst.sgstPaise)).toBeLessThanOrEqual(1);
        }
  });

  test.todo('golden: Maharashtra ticket from the client worked example (Q4)');
  test.todo('golden: Kerala ticket with LBET from the client worked example (Q4)');
  test.todo('golden: Tamil Nadu tickets × film types from the client worked examples (Q4)');
});

describe('policy checks', () => {
  test('slab gaps, overlaps, open end: the spec table reports exactly ₹105.01–₹117.99', () => {
    expect(slabProblems(SPEC_SLABS)).toEqual([{ type: 'GAP', fromPaise: 10501, toPaise: 11799 }]);
    expect(slabProblems(FULL_SLABS)).toEqual([]);
    expect(slabProblems([])).toEqual([{ type: 'EMPTY' }]);
    expect(slabProblems([{ fromPaise: 0, toPaise: 100, cgstBp: 0, sgstBp: 0 }])).toEqual([
      { type: 'NO_OPEN_END', fromPaise: 101, toPaise: null },
    ]);
    expect(
      slabProblems([
        { fromPaise: 0, toPaise: 200, cgstBp: 0, sgstBp: 0 },
        { fromPaise: 150, toPaise: null, cgstBp: 0, sgstBp: 0 },
      ]),
    ).toEqual([{ type: 'OVERLAP', index: 1, fromPaise: 150, toPaise: null }]);
    expect(
      slabProblems([
        { fromPaise: 0, toPaise: null, cgstBp: 0, sgstBp: 0 },
        { fromPaise: 500, toPaise: 400, cgstBp: 0, sgstBp: 0 },
      ]),
    ).toEqual([{ type: 'BAD_RANGE', index: 1, fromPaise: 500, toPaise: 400 }]);
    expect(
      slabProblems([
        { fromPaise: 0, toPaise: null, cgstBp: 0, sgstBp: 0 },
        { fromPaise: 500, toPaise: null, cgstBp: 0, sgstBp: 0 },
      ]),
    ).toEqual([{ type: 'OVERLAP', index: 1, fromPaise: 500, toPaise: null }]);
    expect(slabProblems([{ fromPaise: 1, toPaise: null, cgstBp: 0, sgstBp: 0 }])).toEqual([
      { type: 'GAP', fromPaise: 0, toPaise: 0 },
    ]);
  });

  test('LBET: every film type needs a rate; fixed needs one rate; disabled needs nothing', () => {
    expect(lbetProblems(null)).toEqual([]);
    expect(lbetProblems({ enabled: false })).toEqual([]);
    expect(lbetProblems(kerala.lbet)).toEqual([]);
    expect(lbetProblems({ ...tamilNadu.lbet, rates: { REGIONAL: 800, HOLLYWOOD: 1500 } })).toEqual([
      { type: 'MISSING_FILM_TYPE_RATE', filmType: 'OTHERS' },
    ]);
    expect(lbetProblems({ enabled: true, method: 'X' })).toEqual([
      { type: 'NO_METHOD' },
      { type: 'NO_RATE_MODE' },
    ]);
    expect(lbetProblems({ enabled: true, rateMode: 'FIXED', method: 'EXCLUSIVE' })).toEqual([
      { type: 'NO_FIXED_RATE' },
    ]);
  });

  test('selection: before / at / after boundaries, open end, scheduled future, date basis (Q5)', () => {
    const v1 = { id: 1, effectiveFromUtc: '2026-04-01T00:00:00Z', effectiveToUtc: '2027-04-01T00:00:00Z' };
    const v2 = { id: 2, effectiveFromUtc: '2027-04-01T00:00:00Z', effectiveToUtc: null };
    const at = (t, sale) => selectPolicy([v1, v2], { showAtUtc: t, saleAtUtc: sale })?.id ?? null;
    expect(at('2026-03-31T23:59:59Z')).toBeNull();
    expect(at('2026-04-01T00:00:00Z')).toBe(1);
    expect(at('2027-03-31T23:59:59.999Z')).toBe(1);
    expect(at('2027-04-01T00:00:00Z')).toBe(2);
    expect(at(new Date('2030-01-01T00:00:00Z'))).toBe(2);
    // Sold in March for an April show: show date decides by default …
    expect(at('2027-04-02T10:00:00Z', '2027-03-20T10:00:00Z')).toBe(2);
    // … sale date when the policy says so.
    const sale = [
      { ...v1, dateBasis: 'SALE' },
      { ...v2, dateBasis: 'SALE' },
    ];
    expect(
      selectPolicy(sale, { showAtUtc: '2027-04-02T10:00:00Z', saleAtUtc: '2027-03-20T10:00:00Z' }).id,
    ).toBe(1);
    expect(selectPolicy([], { showAtUtc: '2027-01-01T00:00:00Z' })).toBeNull();
    expect(selectPolicy(undefined, { showAtUtc: '2027-01-01T00:00:00Z' })).toBeNull();
  });

  test('show tax only when at least one ticket was sold', () => {
    expect(showTaxAmount({ amountPaise: 10000 }, 0)).toBe(0);
    expect(showTaxAmount({ amountPaise: 10000 }, 1)).toBe(10000);
    expect(showTaxAmount({ amountPaise: 10000 }, 150)).toBe(10000);
    expect(showTaxAmount(null, 10)).toBe(0);
  });
});
