'use strict';
// Booking Express app factory (no listen). Mounts:
//   /api/booking/sessions — buying without an account
//   /api/booking/shows    — shows on sale, seat map (anyone on the company's web address)
//   /api/booking/holds    — holding seats, and a voucher for them (guest session)
//   /api/booking/payments — how a payment stands (guest session)
//   /api/booking/bookings — the guest's tickets
//   /api/booking/webhooks — the payment gateway's messages (signed)
const { createClientProcedures } = require('@cbp/db');
const { createBooking } = require('@cbp/booking-core');
const { buildApp } = require('@cbp/common/http/buildApp');
const { createTokenService, readAudienceKeys } = require('@cbp/common/auth/tokens');
const { tenantContext } = require('@cbp/common/auth/middleware');
const {
  guestSessionLimiter,
  holdLimiter,
  voucherLimiters,
  paymentLimiter,
  browseLimiter,
} = require('@cbp/common/rateLimiters');
const { createGuestSessions } = require('./services/guestSessions.service');
const { createBookingService } = require('./services/booking.service');
const { visitor, guest } = require('./http/principals');
const { createWebhookRoute } = require('./http/webhooks');
const {
  sessionsTable,
  showsTable,
  holdsTable,
  vouchersTable,
  paymentsTable,
  bookingsTable,
} = require('./routes/booking.routes');

/**
 * @param {object} env validated config (src/config.js)
 * @param {object} [deps] test seams: tokens, procedures, resolveHost, loadPrincipal, booking, gateways, limits
 */
function createApp(env, deps = {}) {
  const tokens =
    deps.tokens ||
    createTokenService({
      audiences: {
        customer: readAudienceKeys({
          privateKeyPath: env.JWT_CUSTOMER_PRIVATE_KEY_PATH,
          publicKeyPath: env.JWT_CUSTOMER_PUBLIC_KEY_PATH,
          previousPublicKeyPath: env.JWT_CUSTOMER_PREVIOUS_PUBLIC_KEY_PATH,
        }),
      },
      issuer: env.JWT_ISSUER,
      accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
    });
  const engine =
    deps.booking ||
    createBooking({
      procedures: deps.procedures || createClientProcedures(env),
      env,
      gateways: deps.gateways,
    });
  const booking = createBookingService({ isProduction: env.NODE_ENV === 'production', booking: engine });
  const sessions = createGuestSessions({ tokens, encryptionKey: env.CREDENTIALS_ENCRYPTION_KEY });
  const limits = deps.limits || {};
  const webhooks = createWebhookRoute(engine, limits.webhooks);
  const anyone = { authenticate: visitor(deps.resolveHost), tenantContext: tenantContext() };
  const buyer = {
    authenticate: guest({ tokens, resolveHost: deps.resolveHost, loadPrincipal: deps.loadPrincipal }),
    tenantContext: tenantContext(),
  };

  const app = buildApp({
    env,
    docs: { service: 'booking', base: '/api/booking' },
    limits,
    webhooks: webhooks.mount,
    mount(app) {
      sessionsTable(sessions).mount(app, {
        ...anyone,
        limiter: guestSessionLimiter({ limit: env.GUEST_SESSIONS_PER_IP_PER_HOUR, ...limits.sessions }),
      });
      showsTable(booking).mount(app, { ...anyone, limiter: browseLimiter(limits.browse) });
      holdsTable(booking).mount(app, { ...buyer, limiter: holdLimiter(limits.holds) });
      vouchersTable(booking).mount(app, { ...buyer, limiter: voucherLimiters(limits.vouchers) });
      paymentsTable(booking).mount(app, { ...buyer, limiter: paymentLimiter(limits.payments) });
      bookingsTable(booking).mount(app, buyer);
    },
  });
  app.locals.webhooks = webhooks;
  return app;
}

module.exports = { createApp };
