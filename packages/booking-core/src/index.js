'use strict';
// The booking engine (docs/booking-engine.md): the booking and partner services both sell through it, so there
// is one set of rules and one order of locks.
const { createQuote } = require('./quote');
const { createHold } = require('./hold');
const { claim } = require('./claim');
const { release } = require('./release');
const { extend } = require('./extend');
const { getHold } = require('./holdView');
const { confirm, NoBookingError, OUTCOMES } = require('./confirm');
const { settle } = require('./settle');
const { createBookingView } = require('./bookingView');
const { createTickets } = require('./ticket');
const { showLayout, showStatus } = require('./availability');
const { listShows } = require('./showList');
const { RELEASE_EXPIRED_HOLDS, endExpiredHolds } = require('./expiry');
const { countBookings, endShowSales } = require('./cancelShow');

/**
 * @param {{ procedures: { hasTax: boolean, taxBreakup: Function }, env: object }} deps
 *   procedures: createClientProcedures(env); env: validated config with parts.credentials
 */
function createBooking({ procedures, env }) {
  const quote = createQuote({ procedures });
  return {
    quote,
    claim,
    hold: createHold({ quote, claim }),
    release,
    extend,
    getHold,
    confirm,
    settle,
    ...createBookingView(createTickets(env)),
    listShows,
    showLayout,
    showStatus,
  };
}

module.exports = {
  createBooking,
  NoBookingError,
  OUTCOMES,
  RELEASE_EXPIRED_HOLDS,
  endExpiredHolds,
  countBookings,
  endShowSales,
};
