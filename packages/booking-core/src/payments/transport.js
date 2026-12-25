'use strict';
// The connection to a gateway: kept open between calls, at most 24 at once, and with an address that survives a
// name server that fails for a moment. On a live server that was the usual reason why payments couldn't start.
const dns = require('node:dns');
const { Agent, fetch } = require('undici');
const { logger } = require('@cbp/common/logger');

const FRESH_MS = 30 * 1000;
const STALE_MS = 10 * 60 * 1000;

/**
 * `dns.lookup` that remembers its answers for 30 seconds, and for 10 minutes when asking again fails. Only addresses
 * the name server gave are used, and the certificate is still checked against the name.
 */
function createLookup({ lookup = dns.lookup, now = Date.now } = {}) {
  const known = new Map();
  return function cachedLookup(hostname, options, callback) {
    const answer = (addresses) =>
      options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
    const key = `${hostname}|${options.family ?? 0}`;
    const last = known.get(key);
    const age = last ? now() - last.at : Infinity;
    if (age < FRESH_MS) return answer(last.addresses);
    return lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (!err && addresses.length) {
        known.set(key, { addresses, at: now() });
        return answer(addresses);
      }
      if (age < STALE_MS) {
        logger.warn('name server failed, using the last address', { hostname, code: err?.code ?? null });
        return answer(last.addresses);
      }
      return callback(err ?? new Error(`No address for ${hostname}`));
    });
  };
}

/** A `fetch` with its own connections. */
function createFetch() {
  const dispatcher = new Agent({
    connections: 24,
    keepAliveTimeout: 30 * 1000,
    connect: { lookup: createLookup() },
  });
  return (url, options) => fetch(url, { ...options, dispatcher });
}

module.exports = { createFetch, createLookup };
