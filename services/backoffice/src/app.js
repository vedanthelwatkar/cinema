'use strict';
// Backoffice Express app factory (no listen). Mounts:
//   /api/admin/auth                — staff auth
//   /api/admin/platform/tenants    — platform admin only
//   /api/admin/uploads/:entity     — tenant uploads
//   /api/admin/masters/<key>       — tenant masters (generic pattern)
//   /api/admin/global-masters/<key>, /api/admin/platform/masters/<key> — global masters
//   /api/admin/users, /api/admin/roles — staff users and roles
//   /api/admin/screens             — screens, seat layouts, seat blocks, online seat rules
//   /api/admin/movies              — movies and their tabs (classification, credits, distributors, media, …)
//   /api/admin/shows               — the schedule: shows with their prices and sales channels
//   /api/admin/address             — PIN code lookup (shared address lists)
//   /api/admin/payment-accounts    — the payment gateway account of each company
//   /api/admin/settings            — the company's settings: hold time, seat limits, start of the day
//   /api/admin/messages            — booking emails: which are sent, and a preview
//   /api/admin/bookings            — search and details of bookings
//   /api/admin/refunds             — refunds: failed ones are tried again or settled outside
//   /api/admin/payments            — payments that need attention
//   /api/admin/vouchers            — vouchers, their codes and where they were used
//   /api/admin/tax                 — tax policies (versioned), show tax rules, simulator
const { buildApp } = require('@cbp/common/http/buildApp');
const { createTokenService, readAudienceKeys } = require('@cbp/common/auth/tokens');
const { createLoginThrottle } = require('@cbp/common/auth/loginThrottle');
const { authenticate, tenantContext } = require('@cbp/common/auth/middleware');
const { loadStaffPrincipal } = require('@cbp/common/auth/principal');
const { authLimiter, loginLimiter, changePasswordLimiter } = require('@cbp/common/rateLimiters');
const { sameOriginOnly } = require('@cbp/common/http/sameOrigin');
const { createAuthService } = require('./services/auth.service');
const { createAuthController } = require('./controllers/auth.controller');
const { createAuthRouter } = require('./routes/auth.routes');
const { createPlatformRouter } = require('./routes/platform.routes');
const { createUploadRouter } = require('./routes/upload.routes');
const { mountTenantMasters, mountGlobalMasters } = require('./routes/masters.routes');
const { mountCinemas } = require('./routes/cinemas.routes');
const { mountUsersAndRoles } = require('./routes/users.routes');
const { mountScreens } = require('./routes/screens.routes');
const { mountMovies } = require('./routes/movies.routes');
const { mountShows } = require('./routes/shows.routes');
const { mountTax } = require('./routes/tax.routes');
const { mountPaymentAccounts } = require('./routes/paymentAccounts.routes');
const { mountSettings } = require('./routes/settings.routes');
const { mountMessages } = require('./routes/messages.routes');
const { mountBookings } = require('./routes/bookings.routes');
const { mountVouchers } = require('./routes/vouchers.routes');
const { mountAddress } = require('./routes/address.routes');
const { createClientProcedures } = require('@cbp/db');
const { configureFiles } = require('./files');
const { uploadRoots } = require('@cbp/common/upload');

/**
 * @param {object} env validated config (src/config.js)
 * @param {object} [deps] test seams: tokens, loadPrincipal, limits
 */
function createApp(env, deps = {}) {
  configureFiles({ roots: uploadRoots(env) });
  const tokens =
    deps.tokens ||
    createTokenService({
      // A2.3: backoffice mints and verifies staff tokens only; boot fails on a bad pair (A17).
      audiences: {
        staff: readAudienceKeys({
          privateKeyPath: env.JWT_STAFF_PRIVATE_KEY_PATH,
          publicKeyPath: env.JWT_STAFF_PUBLIC_KEY_PATH,
          previousPublicKeyPath: env.JWT_STAFF_PREVIOUS_PUBLIC_KEY_PATH,
        }),
      },
      issuer: env.JWT_ISSUER,
      accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
    });
  const auth = authenticate({ tokens, loadPrincipal: deps.loadPrincipal || loadStaffPrincipal });
  const ctx = tenantContext();
  const procedures = deps.procedures || createClientProcedures(env);
  const limits = deps.limits || {};
  // Shared: a password set by an admin ends the wait its owner's wrong guesses built up.
  const throttle = createLoginThrottle();
  const limiters = {
    login: loginLimiter({ limit: env.LOGIN_FAILURES_PER_IP_PER_15MIN, ...limits.login }),
    refresh: authLimiter({ limit: env.SESSION_REQUESTS_PER_IP_PER_15MIN, ...limits.refresh }),
    logout: authLimiter({ limit: env.SESSION_REQUESTS_PER_IP_PER_15MIN, ...limits.logout }),
    changePassword: changePasswordLimiter(limits.changePassword),
  };

  return buildApp({
    env,
    docs: { service: 'backoffice', base: '/api/admin' },
    limits,
    // A 1,000-seat draft from the designer is ~110–130 KB (8 fields per seat).
    jsonLimits: { '/api/admin/screens/:id/layouts/draft': '300kb' },
    mount(app) {
      const authService = createAuthService({ tokens, env, throttle });
      app.use(
        '/api/admin/auth',
        createAuthRouter({
          controller: createAuthController(authService, env),
          authenticate: auth,
          tenantContext: ctx,
          limiters,
          sameOrigin: sameOriginOnly(env.CORS_ALLOWED_ORIGINS_LIST),
        }),
      );
      app.use(
        '/api/admin/platform/tenants',
        createPlatformRouter({ env, throttle, authenticate: auth, tenantContext: ctx }),
      );
      app.use(
        '/api/admin/uploads',
        createUploadRouter({ env, authenticate: auth, tenantContext: ctx, limits }),
      );
      mountTenantMasters(app, { authenticate: auth, tenantContext: ctx, env, limits });
      mountGlobalMasters(app, { authenticate: auth, tenantContext: ctx });
      mountCinemas(app, { authenticate: auth, tenantContext: ctx });
      mountUsersAndRoles(app, { authenticate: auth, tenantContext: ctx, env, limits, throttle });
      mountScreens(app, { authenticate: auth, tenantContext: ctx });
      mountMovies(app, { authenticate: auth, tenantContext: ctx, roots: uploadRoots(env), procedures });
      mountShows(app, { authenticate: auth, tenantContext: ctx, procedures });
      mountPaymentAccounts(app, { authenticate: auth, tenantContext: ctx, env });
      mountSettings(app, { authenticate: auth, tenantContext: ctx });
      mountMessages(app, { authenticate: auth, tenantContext: ctx, env });
      mountBookings(app, { authenticate: auth, tenantContext: ctx, env });
      mountVouchers(app, { authenticate: auth, tenantContext: ctx });
      mountAddress(app, { authenticate: auth, tenantContext: ctx });
      mountTax(app, { authenticate: auth, tenantContext: ctx, procedures });
    },
  });
}

module.exports = { createApp };
