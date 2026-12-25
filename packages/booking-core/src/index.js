'use strict';
// The booking engine (docs/booking-engine.md): the booking and partner services both sell through it, so there
// is one set of rules and one order of locks.
const { createQuote } = require('./quote');
const { createHold } = require('./hold');
const { claim } = require('./claim');
const { release } = require('./release');
const { extend } = require('./extend');
const { getHold } = require('./holdView');
const { showLayout, showStatus } = require('./availability');
const { listShows } = require('./showList');
const { RELEASE_EXPIRED_HOLDS, endExpiredHolds } = require('./expiry');
const { countBookings, endShowSales } = require('./cancelShow');

/** @param {{ procedures: { hasTax: boolean, taxBreakup: Function } }} deps createClientProcedures(env) */
function createBooking({ procedures }) {
  const quote = createQuote({ procedures });
  return {
    quote,
    claim,
    hold: createHold({ quote, claim }),
    release,
    extend,
    getHold,
    listShows,
    showLayout,
    showStatus,
  };
}

module.exports = { createBooking, RELEASE_EXPIRED_HOLDS, endExpiredHolds, countBookings, endShowSales };
