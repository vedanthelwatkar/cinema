'use strict';
// One rule for changes that reach beyond the caller's cinemas (D87, F10/D89): only a tenant-wide
// user (ctx.cinemaIds === null, i.e. not limited to some cinemas) may make them. Tax policies,
// roles, companies (PAN, GSTINs), films (one row for every cinema, N5/D96), film rebates (every cinema
// of a state), the company's own lists (areas, territories, cinema types, seat categories, sales channels,
// brands, a film territory's states; D105) and a cinema's company, GSTIN
// override, state, time zone and business-day start (tax and the business day of every booking).
const { ForbiddenError } = require('@cbp/common/errors');

/** @param {{ cinemaIds: number[]|null }} ctx */
const isTenantWide = (ctx) => ctx.cinemaIds === null;

/**
 * @param {{ cinemaIds: number[]|null }} ctx
 * @param {string} what  sentence start naming what is changed, e.g. 'Tax policies apply to every cinema'
 */
function assertTenantWide(ctx, what) {
  if (!isTenantWide(ctx)) throw new ForbiddenError(`${what}; only a tenant-wide user can change them.`);
}

module.exports = { isTenantWide, assertTenantWide };
