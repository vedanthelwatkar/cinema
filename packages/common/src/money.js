'use strict';
// Money is integer paise everywhere. Rates are basis points (9% = 900).
// Rounding for tax is pending the client's worked examples (Q4); callers pass the mode explicitly.

// HALF_UP .5 away from zero, HALF_EVEN banker's, DOWN toward zero, UP away from zero.
// A6.12: one definition; the tax policy column and this module use the same constant.
const { TAX_ROUNDING: ROUNDING } = require('./constants');

function assertPaise(value, name = 'amount') {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${name} must be an integer number of paise, got ${String(value)}`);
  }
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} is outside the safe integer range`);
  return value;
}

function assertBp(value, name = 'rate') {
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be an integer number of basis points, got ${String(value)}`);
  }
  return value;
}

function addPaise(...amounts) {
  let total = 0;
  for (const a of amounts) total = assertPaise(total + assertPaise(a));
  return total;
}

/** Integer division of BigInts with an explicit rounding mode. */
function divRound(n, d, mode) {
  if (!Object.prototype.hasOwnProperty.call(ROUNDING, mode))
    throw new RangeError(`unknown rounding mode ${mode}`);
  if (d === 0n) throw new RangeError('division by zero');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const q = n / d; // truncates toward zero
  const r = n % d;
  if (r === 0n) return q;
  const sign = n < 0n ? -1n : 1n;
  const twiceR = (r < 0n ? -r : r) * 2n;
  switch (mode) {
    case ROUNDING.DOWN:
      return q;
    case ROUNDING.UP:
      return q + sign;
    case ROUNDING.HALF_UP:
      return twiceR >= d ? q + sign : q;
    case ROUNDING.HALF_EVEN:
      if (twiceR > d) return q + sign;
      if (twiceR < d) return q;
      return q % 2n === 0n ? q : q + sign;
    default:
      throw new RangeError(`unknown rounding mode ${mode}`);
  }
}

/**
 * paise × bp / 10000, rounded with an explicit mode. Exact: uses BigInt internally.
 * @param {number} paise integer
 * @param {number} bp integer basis points
 * @param {keyof ROUNDING} [rounding] default HALF_UP
 */
function applyBp(paise, bp, rounding = ROUNDING.HALF_UP) {
  assertPaise(paise, 'paise');
  assertBp(bp, 'bp');
  const out = divRound(BigInt(paise) * BigInt(bp), 10000n, rounding);
  return assertPaise(Number(out), 'result');
}

/** paise × num / den with explicit rounding (e.g. GST-inclusive splits: P × g / (10000 + g)). */
function mulDiv(paise, num, den, rounding = ROUNDING.HALF_UP) {
  assertPaise(paise, 'paise');
  assertBp(num, 'num');
  assertBp(den, 'den');
  return assertPaise(Number(divRound(BigInt(paise) * BigInt(num), BigInt(den), rounding)), 'result');
}

/** Rupees string for display/logs only (e.g. 12345 → "123.45"). Never parse it back. */
function formatRupees(paise) {
  assertPaise(paise);
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

module.exports = { ROUNDING, assertPaise, assertBp, addPaise, applyBp, mulDiv, formatRupees };
