'use strict';
// Standard error body: { error: { code, message, details?, requestId } }.
// Never leaks stacks, SQL text or internal ids; unknown errors are logged and become 500 INTERNAL.
const { AppError, ServiceBusyError, CODES } = require('./errors');
const { isDeadlock, isDbUnavailable } = require('@cbp/db');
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
  // Requests the client broke off or encoded in a way we don't read (body-parser), and a path
  // parameter that isn't valid percent-encoding (router): the client's mistake, not ours.
  if (err && ['request.aborted', 'request.size.invalid'].includes(err.type)) {
    return new AppError(400, CODES.VALIDATION_ERROR, 'The request body was cut off.');
  }
  if (err && ['encoding.unsupported', 'charset.unsupported'].includes(err.type)) {
    return new AppError(415, CODES.UNSUPPORTED_MEDIA_TYPE, 'Unsupported body encoding.');
  }
  if (err instanceof URIError) {
    return new AppError(400, CODES.VALIDATION_ERROR, 'Malformed URL.');
  }
  // A deadlock victim was rolled back whole, so the same request can simply be sent again.
  if (err && isDeadlock(err)) {
    return new ServiceBusyError('The service is busy. Try again shortly.', { reason: 'DEADLOCK' });
  }
  // A5.2: no pool connection within DB_POOL_ACQUIRE_MS. The pool is saturated: shed the request
  // with a retryable 503 instead of a 500.
  if (err && err.name === 'SequelizeConnectionAcquireTimeoutError') {
    return new ServiceBusyError('The service is busy. Try again shortly.', { reason: 'DB_POOL' });
  }
  // The database is down, restarting or refuses our login: no connection was made, so the step that
  // failed did nothing and the request can be sent again (D105).
  if (err && isDbUnavailable(err)) {
    return new ServiceBusyError(
      'The service is temporarily unavailable. Try again shortly.',
      { reason: 'DB_UNAVAILABLE' },
      5,
    );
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
    if (res.locals.responseEnding) return;
    if (res.headersSent) {
      // Failed halfway through a streamed answer: cut the connection, so the client sees a broken
      // response now instead of waiting for one that never ends.
      if (!res.writableEnded) res.destroy();
      return;
    }
    // A route may let the browser keep its answer; never a refusal or a fault.
    res.set('Cache-Control', 'no-store');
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
