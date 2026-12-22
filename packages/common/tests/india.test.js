'use strict';
const india = require('../src/india');

describe('GSTIN', () => {
  test.each(['27AAPFU0939F1ZV', '29AAGCB7383J1Z4'])('%s is valid', (g) => {
    expect(india.isGstin(g)).toBe(true);
  });

  test('a wrong check digit, wrong shape, lower case or wrong length is invalid', () => {
    expect(india.isGstin('27AAPFU0939F1ZW')).toBe(false);
    expect(india.isGstin('27AAPFU0939F1AV')).toBe(false); // 14th must be Z
    expect(india.isGstin('27aapfu0939f1zv')).toBe(false);
    expect(india.isGstin('27AAPFU0939F1Z')).toBe(false);
    expect(india.isGstin(null)).toBe(false);
  });

  test('state code and embedded PAN', () => {
    expect(india.gstinStateCode('27AAPFU0939F1ZV')).toBe('27');
    expect(india.gstinPan('27AAPFU0939F1ZV')).toBe('AAPFU0939F');
  });

  test('check char is computed from the first 14 characters', () => {
    expect(india.gstinCheckChar('27AAPFU0939F1Z')).toBe('V');
  });
});

test('gstinProblem: check digit, then the state code, then the PAN', () => {
  const G = '27AAPFU0939F1ZV';
  const mh = { GstStateCode: '27' };
  expect(india.gstinProblem(G, { state: mh, pan: 'AAPFU0939F' })).toBeNull();
  expect(india.gstinProblem(G, {})).toBeNull();
  expect(india.gstinProblem('27AAPFU0939F1ZW', { state: mh }).type).toBe('gstin.checksum');
  expect(india.gstinProblem(G, { state: { GstStateCode: '32' } }).type).toBe('gstin.state');
  expect(india.gstinProblem(G, { state: { GstStateCode: null } }).type).toBe('gstin.state');
  expect(india.gstinProblem(G, { state: mh, pan: 'AAAPA1234A' }).type).toBe('gstin.pan');
});

test('PAN, CIN, LLPIN, TAN, FSSAI shapes', () => {
  expect(india.isPan('AAPFU0939F')).toBe(true);
  expect(india.isPan('AAPF00939F')).toBe(false);
  expect(india.isCin('U92100MH2001PTC123456')).toBe(true);
  expect(india.isCin('X92100MH2001PTC123456')).toBe(false);
  expect(india.isLlpin('AAC-1234')).toBe(true);
  expect(india.isTan('MUMA12345A')).toBe(true);
  expect(india.isFssai('11520013000456')).toBe(true);
  expect(india.isFssai('1152001300045')).toBe(false);
});

describe('R31: GSTIN state code', () => {
  const india = require('../src/india');
  const withCheck = (first14) => first14 + india.gstinCheckChar(first14);
  test('00 and codes outside 01–38, 97, 99 are not valid state codes', () => {
    expect(india.isGstin(withCheck('27AAPFU0939F1Z'))).toBe(true);
    expect(india.isGstin(withCheck('97AAPFU0939F1Z'))).toBe(true);
    expect(india.isGstin(withCheck('00AAPFU0939F1Z'))).toBe(false);
    expect(india.isGstin(withCheck('39AAPFU0939F1Z'))).toBe(false);
    expect(india.isGstin(withCheck('50AAPFU0939F1Z'))).toBe(false);
  });
});
