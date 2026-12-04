'use strict';
// Shared Express app skeleton. Middleware order (docs/api-conventions.md):
// requestId → helmet → cors → (raw body for webhooks) → express.json(limit) → hpp → rateLimit
// → [routes: authenticate → tenantContext → authorize → validate → idempotency → controller]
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
const { configureIdempotency } = require('../idempotency');
const { errorHandler, notFoundHandler } = require('../errorHandler');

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
 */
function healthRoute(app) {
  app.get('/health', (req, res) => res.json({ status: 'ok' }));
}

/**
 * @param {object} opts
 * @param {object} opts.env validated env (parts.base at least)
 * @param {(app: import('express').Express) => void} opts.mount mounts the service's routers
 * @param {(app: import('express').Express) => void} [opts.webhooks] raw-body routes, mounted before express.json()
 * @param {object} [opts.limits] override rate limiter options (tests)
 */
function buildApp({ env, mount, webhooks, limits = {} }) {
  if (env.IDEMPOTENCY_STALE_SECONDS) configureIdempotency({ staleSeconds: env.IDEMPOTENCY_STALE_SECONDS });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.set('query parser', 'simple');

  const allowed = new Set(env.CORS_ALLOWED_ORIGINS_LIST || []);

  app.use(requestId());
  app.use(requestLogger());
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => cb(null, Boolean(origin) && allowed.has(origin)),
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id'],
      maxAge: 600,
    }),
  );
  if (webhooks) webhooks(app);
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(pinQuery());
  app.use(hpp());
  healthRoute(app);
  app.use(globalLimiter(limits.global));
  mount(app);
  app.use(notFoundHandler());
  app.use(errorHandler());
  return app;
}

module.exports = { buildApp };
