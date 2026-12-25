'use strict';
// Shared Express app skeleton. Middleware order (docs/api-conventions.md):
// forwarded-for ports off → requestId → helmet → cors → no-store → /health, /health/ready → concurrency gate (process)
// → deadline signal → (raw body for webhooks) → concurrency gate (per address) → rateLimit → express.json(limit) → hpp → [routes: authenticate → tenantContext → authorize → validate → idempotency → controller]
// → errorHandler
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const hpp = require('hpp');
const cookieParser = require('cookie-parser');
const { requestId } = require('../requestId');
const { requestLogger } = require('./requestLogger');
const { pinQuery } = require('../validate');
const { globalLimiter } = require('../rateLimiters');
const { concurrencyGate, requestDeadline } = require('./loadShedding');
const { configureIdempotency } = require('../idempotency');
const { errorHandler, notFoundHandler } = require('../errorHandler');
const { ServiceBusyError } = require('../errors');
const { createReadiness } = require('./readiness');
const { mountApiDocs } = require('./apiDocs');
const { forwardedForWithoutPorts } = require('./forwardedFor');

/**
 * @openapi
 * /health:
 *   get:
 *     summary: Liveness probe
 *     security: []
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: Process is up
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [status]
 *               properties:
 *                 status: { type: string, enum: [ok] }
 * /health/ready:
 *   get:
 *     summary: Readiness probe, the database answers too
 *     security: []
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: Ready for requests
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [status]
 *               properties:
 *                 status: { type: string, enum: [ok] }
 *       503:
 *         description: Not ready
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorBody' }
 */
function healthRoutes(app, isReady) {
  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (req, res) => {
    if (!(await isReady())) throw new ServiceBusyError('The service is not ready.');
    res.json({ status: 'ok' });
  });
}

/**
 * @param {object} opts
 * @param {object} opts.env validated env (parts.base at least)
 * @param {(app: import('express').Express) => void} opts.mount mounts the service's routers
 * @param {(app: import('express').Express) => void} [opts.webhooks] raw-body routes, mounted before express.json()
 * @param {object} [opts.limits] override rate limiter options (tests)
 * @param {Record<string, string>} [opts.jsonLimits] larger JSON body limits for named paths
 *   (default 100kb everywhere else), e.g. a 1,000-seat layout
 * @param {{ service: string, base: string, intro?: string }} [opts.docs] published API docs at
 *   <base>/docs, when API_DOCS_ENABLED
 * @param {() => Promise<boolean>} [opts.isReady] tests only
 */
function buildApp({ env, mount, webhooks, limits = {}, jsonLimits = {}, docs, isReady = createReadiness() }) {
  configureIdempotency({ staleSeconds: env.IDEMPOTENCY_STALE_SECONDS, nodeEnv: env.NODE_ENV });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.set('query parser', 'simple');

  const allowed = new Set(env.CORS_ALLOWED_ORIGINS_LIST || []);

  app.use(forwardedForWithoutPorts());
  app.use(requestId());
  app.use(requestLogger());
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => cb(null, Boolean(origin) && allowed.has(origin)),
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'X-Request-Id',
        'If-Match',
        'If-None-Match',
      ],
      exposedHeaders: ['X-Request-Id', 'ETag', 'Retry-After', 'Idempotent-Replayed'],
      maxAge: 600,
    }),
  );
  // A12: API responses carry tokens and tenant data; no browser or shared proxy may keep them.
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  // Liveness answers even under load: shedding a probe would get a busy process restarted.
  healthRoutes(app, isReady);
  // A5.2/A45: shed load before any body is read; give every request a deadline its data access
  // checks before starting new work.
  const maxInFlight = env.MAX_IN_FLIGHT_REQUESTS || 200;
  app.use(concurrencyGate({ maxInFlight }));
  app.use(requestDeadline({ timeoutMs: env.HTTP_REQUEST_TIMEOUT_MS || 30000 }));
  // Webhooks count towards the process limit only: those of every company come from the gateway's few addresses.
  if (webhooks) webhooks(app);
  app.use(concurrencyGate({ maxInFlight, maxPerIp: env.MAX_IN_FLIGHT_PER_IP }));
  // A16: a rate-limited client is refused before its body is read and parsed.
  app.use(
    globalLimiter({
      ...(env.RATE_LIMIT_PER_IP_PER_MIN ? { limit: env.RATE_LIMIT_PER_IP_PER_MIN } : {}),
      ...limits.global,
    }),
  );
  if (docs && env.API_DOCS_ENABLED) mountApiDocs(app, docs);
  // Public images: the client's proxy serves this folder in production; a developer has no proxy.
  if (env.NODE_ENV === 'development' && env.UPLOAD_ROOT)
    app.use(env.UPLOAD_PUBLIC_BASE, express.static(env.UPLOAD_ROOT, { index: false }));
  // A body parsed by a path-specific parser is not parsed again by the default one.
  for (const [path, limit] of Object.entries(jsonLimits)) app.use(path, express.json({ limit }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(pinQuery());
  app.use(hpp());
  mount(app);
  app.use(notFoundHandler());
  app.use(errorHandler());
  return app;
}

module.exports = { buildApp };
