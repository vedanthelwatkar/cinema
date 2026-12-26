'use strict';
// How a stored TenantSetting is read: the booking engine, a new cinema and the settings screen must agree on it.
const { TENANT_SETTING_DEFAULTS, TENANT_SETTING_LIMITS } = require('./constants');

/**
 * @param {string} key a key of TENANT_SETTING_LIMITS
 * @param {string} [stored] the row's Value, or nothing without a row
 * @returns {number} always within the limits
 */
function readTenantSetting(key, stored) {
  const { min, max } = TENANT_SETTING_LIMITS[key];
  const fallback = Number(TENANT_SETTING_DEFAULTS[key]);
  const n = Number(stored);
  if (stored === null || stored === undefined || String(stored).trim() === '') return fallback;
  if (!Number.isSafeInteger(n)) return fallback;
  // An hour that isn't one says nothing; a time or a number of seats that is too big means "a lot".
  if (key === 'BUSINESS_DAY_START_HOUR') return n >= min && n <= max ? n : fallback;
  return n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
}

module.exports = { readTenantSetting };
