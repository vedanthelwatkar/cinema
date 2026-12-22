'use strict';
// A5.2 / A45: degrade instead of collapsing under overload.
//
// concurrencyGate: at most maxInFlight requests per process are being handled; the next one gets
//   503 SERVICE_BUSY + Retry-After at once (before its body is read), instead of queuing for a
//   pool connection while the client times out and retries.
// requestDeadline: each request runs with a signal (@cbp/db withRequestSignal). Before a new
//   outermost transaction starts, the signal refuses when the request is older than
//   HTTP_REQUEST_TIMEOUT_MS (503) or the client has disconnected (CLIENT_CLOSED, logged only).
//   It never answers on its own: a handler mid-transaction finishes (statements are bounded by
//   DB_REQUEST_TIMEOUT_MS), so an idempotent write is never answered while it may still commit.
const { ipKeyGenerator } = require('express-rate-limit');
const { withRequestSignal } = require('@cbp/db');
const { AppError, ServiceBusyError, CODES } = require('../errors');

/**
 * D87: maxPerIp keeps one address (e.g. a client that announces bodies and never sends them) from
 * holding every slot; the slot is taken before the body arrives.
 * @param {{ maxInFlight: number, maxPerIp?: number }} opts
 */
function concurrencyGate({ maxInFlight, maxPerIp = maxInFlight }) {
  let inFlight = 0;
  const perIp = new Map(); // only addresses with a request in flight, so at most maxInFlight keys
  const gate = (req, res, next) => {
    const ip = ipKeyGenerator(req.ip || '');
    const mine = perIp.get(ip) || 0;
    if (inFlight >= maxInFlight || mine >= maxPerIp) {
      return next(new ServiceBusyError('The service is busy. Try again shortly.', { reason: 'IN_FLIGHT' }));
    }
    inFlight += 1;
    perIp.set(ip, mine + 1);
    // 'close' fires once for every response: finished, errored or aborted by the client.
    res.once('close', () => {
      inFlight -= 1;
      const left = perIp.get(ip) - 1;
      if (left) perIp.set(ip, left);
      else perIp.delete(ip);
    });
    return next();
  };
  gate.inFlight = () => inFlight;
  return gate;
}

/**
 * @param {{ timeoutMs: number, now?: () => number }} opts
 */
function requestDeadline({ timeoutMs, now = Date.now }) {
  return (req, res, next) => {
    const deadline = now() + timeoutMs;
    const signal = {
      deadline,
      check() {
        // The socket, not req: a request whose body has been read may already be 'destroyed'.
        if (res.destroyed || (req.socket && req.socket.destroyed)) {
          throw new AppError(499, CODES.CLIENT_CLOSED, 'The client closed the connection.');
        }
        if (now() > deadline) {
          throw new ServiceBusyError('The request took too long. Try again shortly.', { reason: 'DEADLINE' });
        }
      },
    };
    req.deadline = deadline;
    withRequestSignal(signal, next);
  };
}

module.exports = { concurrencyGate, requestDeadline };
