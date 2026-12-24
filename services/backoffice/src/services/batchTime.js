'use strict';
// Requests that do many things, each in its own transaction (opening or copying several shows). A request must end
// within 30 seconds and waiting for a screen lock can take 5, so after 15 s no other part is started: the caller
// gets SERVICE_BUSY for the rest and sends it again.
const { ServiceBusyError } = require('@cbp/common/errors');

const START_WITHIN_MS = 15 * 1000;

/** @returns {() => void} call it before each part; it throws once the time is up */
function startLimit() {
  const started = Date.now();
  return () => {
    if (Date.now() - started > START_WITHIN_MS)
      throw new ServiceBusyError('There was no time left for this one. Send it again.');
  };
}

module.exports = { startLimit };
