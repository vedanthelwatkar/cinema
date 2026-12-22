'use strict';
// Indian business identifiers (formats from the issuing authorities). Pure, no I/O.
//   PAN    AAAAA9999A                     (10)
//   GSTIN  SS + PAN + entity + 'Z' + check (15); SS = GST state code; check digit mod 36
//   CIN    L/U 99999 AA 9999 AAA 999999   (21)   LLPIN AAA-9999 (LLPs have no CIN)
//   TAN    AAAA99999A                     (10)
//   FSSAI  14 digits

const PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
// State code 01–38, 97 (other territory) or 99 (centre jurisdiction); 00 is never issued.
const GSTIN = /^(0[1-9]|[12][0-9]|3[0-8]|9[79])[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CIN = /^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/;
const LLPIN = /^[A-Z]{3}-[0-9]{4}$/;
const TAN = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
const FSSAI = /^[0-9]{14}$/;

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** GSTIN check character for the first 14 characters (GSTN's mod-36 scheme). */
function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = ALPHABET.indexOf(first14[i]);
    if (value < 0) return null;
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return ALPHABET[(36 - (sum % 36)) % 36];
}

const isPan = (v) => typeof v === 'string' && PAN.test(v);
const isGstin = (v) => typeof v === 'string' && GSTIN.test(v) && gstinCheckChar(v.slice(0, 14)) === v[14];
const gstinStateCode = (v) => v.slice(0, 2);
const gstinPan = (v) => v.slice(2, 12);
/**
 * Why a GSTIN can't be used: wrong check digit, not the state's GST code, or not the company's PAN.
 * @param {{ state?: { GstStateCode?: string|null }, pan?: string }} against leave out what doesn't apply
 * @returns {{ message: string, type: string } | null}
 */
function gstinProblem(gstin, { state, pan }) {
  if (!isGstin(gstin)) return { message: 'check digit does not match', type: 'gstin.checksum' };
  if (state && (!state.GstStateCode || gstinStateCode(gstin) !== state.GstStateCode))
    return {
      message: `must start with the state's GST code (${state.GstStateCode || 'none set'})`,
      type: 'gstin.state',
    };
  if (pan !== undefined && gstinPan(gstin) !== pan)
    return { message: "must contain the company's PAN", type: 'gstin.pan' };
  return null;
}
const isCin = (v) => typeof v === 'string' && CIN.test(v);
const isLlpin = (v) => typeof v === 'string' && LLPIN.test(v);
const isTan = (v) => typeof v === 'string' && TAN.test(v);
const isFssai = (v) => typeof v === 'string' && FSSAI.test(v);

module.exports = {
  PAN,
  GSTIN,
  CIN,
  LLPIN,
  TAN,
  FSSAI,
  gstinCheckChar,
  isPan,
  isGstin,
  gstinStateCode,
  gstinPan,
  gstinProblem,
  isCin,
  isLlpin,
  isTan,
  isFssai,
};
