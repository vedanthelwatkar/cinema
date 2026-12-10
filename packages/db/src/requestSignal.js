'use strict';
// A5.2/A45: a request's deadline and liveness, carried through async calls so the data layer can
// refuse to START work the client will never see. Node's server.requestTimeout only bounds
// reading the request; nothing bounded a slow handler, and work went on after the client left.
//
// The HTTP layer (@cbp/common/http/loadShedding) runs each request inside withRequestSignal with
// an object whose check() throws when the deadline has passed or the client has disconnected.
// Every outermost transaction calls checkRequestSignal() before it takes a connection. A
// transaction already running is never cut short: its statements are bounded by
// DB_REQUEST_TIMEOUT_MS, and stopping half-way would only roll it back.
const { AsyncLocalStorage } = require('node:async_hooks');

const store = new AsyncLocalStorage();

/**
 * @param {{ check: () => void }} signal check() throws to refuse new work
 * @param {() => any} fn
 */
function withRequestSignal(signal, fn) {
  return store.run(signal, fn);
}

/** Throws the signal's error when the request should do no more work; no-op outside requests. */
function checkRequestSignal() {
  const signal = store.getStore();
  if (signal) signal.check();
}

/**
 * Run fn with no request signal: for bookkeeping that must happen even after the client has
 * gone, such as releasing an idempotency key (otherwise it stays IN_PROGRESS until stale).
 */
function withoutRequestSignal(fn) {
  return store.exit(fn);
}

module.exports = { withRequestSignal, checkRequestSignal, withoutRequestSignal };
