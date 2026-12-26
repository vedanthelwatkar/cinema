'use strict';
// POST /api/booking/webhooks/:provider/:accountId (docs/payments.md → Webhook). Mounted before the JSON parser: the
// signature is over the exact bytes. The gateway is answered as soon as its message is stored; the work follows.
const express = require('express');
const { UnauthenticatedError } = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { concurrencyGate } = require('@cbp/common/http/loadShedding');
const {
  webhookFloodLimiter,
  webhookGuessLimiter,
  webhookRefusalLimiter,
} = require('@cbp/common/rateLimiters');

// Messages worked on at once, over all companies and for one: a burst must not take every database connection.
// The others wait for the job, which looks after 20 seconds.
const AT_ONCE = 10;
const PER_COMPANY = 4;
// Messages being received at once. A request takes its place before its body arrives, so somebody who announces bodies
// and never sends them could otherwise take every place of the customers (D87). One address gets half of them, so the
// same sender can't keep the gateway's messages out; not less, because those of all companies come from a few. Below
// the limit of refused ones, which counts a message until it is answered.
const RECEIVING = 50;
const PER_ADDRESS = RECEIVING / 2;
const BODY_MS = 5000;

/** Hangs up on a sender whose body doesn't come. */
const bodyDeadline = (ms) => (req, res, next) => {
  const timer = setTimeout(() => req.destroy(), ms);
  req.once('end', () => clearTimeout(timer));
  req.once('close', () => clearTimeout(timer));
  next();
};

/** @param {{ receiveWebhook: Function }} booking @param {{ flood?: object, refusals?: object, guesses?: object }} [limits] */
function createWebhookRoute(booking, limits = {}) {
  const running = new Map();

  function start({ tenantId, work }) {
    const ofCompany = [...running.values()].filter((id) => id === tenantId).length;
    if (running.size >= AT_ONCE || ofCompany >= PER_COMPANY) return;
    const p = work()
      .catch((err) => logger.warn('a webhook could not be finished; the job tries again', { err }))
      .finally(() => running.delete(p));
    running.set(p, tenantId);
  }

  return {
    mount(app) {
      // On the plain path: a broken %-escape in a parameter fails before the handlers of its own route.
      app.use('/api/booking/webhooks', webhookFloodLimiter(limits.flood));
      app.post(
        '/api/booking/webhooks/:provider/:accountId',
        concurrencyGate({
          maxInFlight: limits.receiving ?? RECEIVING,
          maxPerIp: limits.receivingPerAddress ?? PER_ADDRESS,
        }),
        webhookGuessLimiter(limits.guesses),
        webhookRefusalLimiter(limits.refusals),
        bodyDeadline(limits.bodyMs ?? BODY_MS),
        express.raw({ type: () => true, limit: '256kb', inflate: false }),
        async (req, res) => {
          const message = await booking.receiveWebhook({
            provider: req.params.provider.toUpperCase(),
            accountId: req.params.accountId,
            rawBody: req.body,
            headers: req.headers,
          });
          // One answer for every reason: it must not tell which accounts exist.
          if (!message) throw new UnauthenticatedError();
          res.json({ received: true });
          if (message.work) start(message);
        },
      );
    },
    /** Resolves when nothing is being worked on: the service waits for it before it closes the database. */
    idle: async () => {
      while (running.size) await Promise.race(running.keys());
    },
  };
}

module.exports = { createWebhookRoute };
