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
//   /api/admin/tax                 — tax policies (versioned), show tax rules, simulator
const { buildApp } = require('@cbp/common/http/buildApp');
const { createTokenService, readAudienceKeys } = require('@cbp/common/auth/tokens');
const { authenticate, tenantContext } = require('@cbp/common/auth/middleware');
const { loadStaffPrincipal } = require('@cbp/common/auth/principal');
const { authLimiter, loginLimiter } = require('@cbp/common/rateLimiters');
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
const { mountTax } = require('./routes/tax.routes');
const { createClientProcedures } = require('@cbp/db');
const { configureFiles } = require('./files');

/**
 * @param {object} env validated config (src/config.js)
 * @param {object} [deps] test seams: tokens, loadPrincipal, limits
 */
function createApp(env, deps = {}) {
  configureFiles({ uploadRoot: env.UPLOAD_ROOT });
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
  const limiters = {
    login: loginLimiter({ limit: env.LOGIN_FAILURES_PER_IP_PER_15MIN, ...limits.login }),
    refresh: authLimiter({ limit: env.SESSION_REQUESTS_PER_IP_PER_15MIN, ...limits.refresh }),
    logout: authLimiter({ limit: env.SESSION_REQUESTS_PER_IP_PER_15MIN, ...limits.logout }),
    // Separate buckets (A16): a flood of forgot-password requests from one office must not
    // block the people in it from using the links they already have.
    forgot: authLimiter({ limit: 10, ...limits.forgot }),
    reset: authLimiter(limits.reset),
  };

  return buildApp({
    env,
    docs: { service: 'backoffice', base: '/api/admin' },
    limits,
    // A 1,000-seat draft from the designer is ~110–130 KB (8 fields per seat).
    jsonLimits: { '/api/admin/screens/:id/layouts/draft': '300kb' },
    mount(app) {
      const authService = createAuthService({ tokens, env });
      // A55: server.js waits for these before closing the pool.
      app.locals.drain = () => authService.drain();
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
        createPlatformRouter({ env, authenticate: auth, tenantContext: ctx }),
      );
      app.use(
        '/api/admin/uploads',
        createUploadRouter({ env, authenticate: auth, tenantContext: ctx, limits }),
      );
      mountTenantMasters(app, { authenticate: auth, tenantContext: ctx, env, limits });
      mountGlobalMasters(app, { authenticate: auth, tenantContext: ctx });
      mountCinemas(app, { authenticate: auth, tenantContext: ctx });
      mountUsersAndRoles(app, { authenticate: auth, tenantContext: ctx, env, limits });
      mountScreens(app, { authenticate: auth, tenantContext: ctx });
      mountMovies(app, { authenticate: auth, tenantContext: ctx, uploadRoot: env.UPLOAD_ROOT, procedures });
      mountTax(app, { authenticate: auth, tenantContext: ctx, env, procedures });
    },
  });
}

module.exports = { createApp };
