'use strict';
// Whether a sales channel may sell a film's tickets: the one rule behind opening a show on a channel and
// every hold (docs/booking-engine.md → Which "sold online" setting wins).
const { SALES_MODULES } = require('./constants');

/** @param {{ IsActive: boolean, AllowedModules: string }} channel a SalesChannel row */
const sellsTickets = (channel) =>
  Boolean(channel.IsActive) && JSON.parse(channel.AllowedModules).includes(SALES_MODULES.TICKETING);

/** @param {boolean} filmRefused MovieSalesChannel says no; no row = allowed */
const maySellFilm = (channel, filmRefused) => sellsTickets(channel) && !filmRefused;

module.exports = { sellsTickets, maySellFilm };
