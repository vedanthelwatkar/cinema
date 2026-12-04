'use strict';
const { applyBp, mulDiv, addPaise, assertPaise, formatRupees, ROUNDING } = require('../src/money');

describe('money', () => {
  test('rejects floats, strings and unsafe integers', () => {
    expect(() => assertPaise(10.5)).toThrow(TypeError);
    expect(() => assertPaise('100')).toThrow(TypeError);
    expect(() => assertPaise(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => applyBp(100.1, 900)).toThrow(TypeError);
    expect(() => applyBp(100, 9.5)).toThrow(TypeError);
    expect(() => addPaise(1, 0.1)).toThrow(TypeError);
    expect(() => addPaise(Number.MAX_SAFE_INTEGER, 1)).toThrow();
  });

  test('applyBp exact cases', () => {
    expect(applyBp(10000, 900)).toBe(900); // 9% of ₹100
    expect(applyBp(0, 1800)).toBe(0);
  });

  test('HALF_UP is the default; .5 rounds away from zero', () => {
    expect(applyBp(50, 100)).toBe(1); // 0.5 → 1
    expect(applyBp(149, 100)).toBe(1); // 1.49 → 1
    expect(applyBp(150, 100)).toBe(2); // 1.5 → 2
    expect(applyBp(-150, 100)).toBe(-2);
  });

  test('explicit rounding modes', () => {
    expect(applyBp(250, 100, ROUNDING.HALF_EVEN)).toBe(2); // 2.5 → 2
    expect(applyBp(350, 100, ROUNDING.HALF_EVEN)).toBe(4); // 3.5 → 4
    expect(applyBp(199, 100, ROUNDING.DOWN)).toBe(1);
    expect(applyBp(101, 100, ROUNDING.UP)).toBe(2);
    expect(() => applyBp(100, 100, 'BANKERS')).toThrow(RangeError);
  });

  test('large values stay exact (no float drift)', () => {
    expect(applyBp(900719925474099, 1)).toBe(90071992547); // 90071992547.4099 → 90071992547
  });

  test('mulDiv for GST-inclusive splits', () => {
    // P = ₹118.00, g = 1800 bp → GST = 11800 × 1800 / 11800 = 1800
    expect(mulDiv(11800, 1800, 11800)).toBe(1800);
  });

  test('formatRupees', () => {
    expect(formatRupees(12345)).toBe('123.45');
    expect(formatRupees(5)).toBe('0.05');
    expect(formatRupees(-105)).toBe('-1.05');
  });
});
