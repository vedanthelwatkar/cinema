'use strict';
const { TENANT_SETTING_DEFAULTS, TENANT_SETTING_LIMITS } = require('../src/constants');
const { readTenantSetting } = require('../src/tenantSettings');

test('every setting has limits, and its default lies within them', () => {
  expect(Object.keys(TENANT_SETTING_LIMITS).sort()).toEqual(Object.keys(TENANT_SETTING_DEFAULTS).sort());
  for (const [key, { min, max }] of Object.entries(TENANT_SETTING_LIMITS)) {
    const n = readTenantSetting(key);
    expect(String(n)).toBe(TENANT_SETTING_DEFAULTS[key]);
    expect(n >= min && n <= max).toBe(true);
  }
});

test.each([
  ['HOLD_TTL_SECONDS', '450', 450],
  ['HOLD_TTL_SECONDS', '5', 60],
  ['HOLD_TTL_SECONDS', '999999', 3600],
  ['MAX_SEATS_PER_BOOKING', '0', 10],
  ['MAX_SEATS_PER_BOOKING', '-3', 10],
  ['MAX_SEATS_PER_BOOKING', '2.5', 10],
  ['MAX_SEATS_PER_BOOKING', 'ten', 10],
  ['MAX_HELD_SEATS_PER_ADDRESS', '5000', 1000],
  ['BUSINESS_DAY_START_HOUR', '0', 0],
  ['BUSINESS_DAY_START_HOUR', '23', 23],
  ['BUSINESS_DAY_START_HOUR', '24', 6],
  ['BUSINESS_DAY_START_HOUR', ' ', 6],
])('%s stored as "%s" is read as %s', (key, stored, value) => {
  expect(readTenantSetting(key, stored)).toBe(value);
});
