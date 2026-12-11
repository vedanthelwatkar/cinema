'use strict';
// Standard error body: { error: { code, message, details?, requestId } }.
// Never leaks stacks, SQL text or internal ids; unknown errors are logged and become 500 INTERNAL.
const { AppError, ServiceBusyError, CODES } = require('./errors');
const { logger } = require('./logger');

function joiDetails(joiError) {
  return joiError.details.map((d) => ({
    path: d.path.join('.'),
    message: d.message.replace(/"/g, ''),
    type: d.type,
  }));
}

function toAppError(err) {
  if (err instanceof AppError) return err;
  if (err && err.isJoi) {
    return new AppError(400, CODES.VALIDATION_ERROR, 'Request validation failed.', joiDetails(err));
  }
  // body-parser
  if (err && err.type === 'entity.parse.failed') {
    return new AppError(400, CODES.VALIDATION_ERROR, 'Malformed JSON body.');
  }
  if (err && err.type === 'entity.too.large') {
    return new AppError(413, CODES.PAYLOAD_TOO_LARGE, 'Request body too large.');
  }
  // A5.2: no pool connection within DB_POOL_ACQUIRE_MS. The pool is saturated: shed the request
  // with a retryable 503 instead of a 500.
  if (err && err.name === 'SequelizeConnectionAcquireTimeoutError') {
    return new ServiceBusyError('The service is busy. Try again shortly.', { reason: 'DB_POOL' });
  }
  // multer
  if (err && err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return new AppError(413, CODES.PAYLOAD_TOO_LARGE, 'File too large.');
    }
    return new AppError(400, CODES.VALIDATION_ERROR, 'Invalid upload.');
  }
  return null;
}

function notFoundHandler() {
  return function notFound(req, res, next) {
    next(new AppError(404, CODES.NOT_FOUND, 'Not found.'));
  };
}

function errorHandler({ log = logger } = {}) {
  // eslint-disable-next-line no-unused-vars
  return function handleError(err, req, res, next) {
    const known = toAppError(err);
    const appErr =
      known || new AppError(500, CODES.INTERNAL, 'Something went wrong. Quote the request id to support.');
    const meta = {
      requestId: req.id,
      method: req.method,
      route: routePattern(req),
      status: appErr.status,
      code: appErr.code,
    };
    if (appErr.status >= 500) log.error('request failed', { ...meta, err });
    else log.info('request rejected', meta);

    // responseEnding: the idempotency fallback holds the first answer back while it stores it.
    if (res.headersSent || res.locals.responseEnding) return;
    if (appErr.retryAfterSeconds) res.set('Retry-After', String(appErr.retryAfterSeconds));
    const body = { code: appErr.code, message: appErr.message };
    if (appErr.details !== undefined) body.details = appErr.details;
    body.requestId = req.id;
    res.status(appErr.status).json({ error: body });
  };
}

function routePattern(req) {
  // createRouter saves the mount path in routerBase: Express has reset baseUrl by the time the
  // app-level error handler runs.
  if (req.route && req.route.path) return `${req.routerBase || req.baseUrl || ''}${req.route.path}`;
  return 'unmatched';
}

module.exports = { errorHandler, notFoundHandler, toAppError, routePattern };
