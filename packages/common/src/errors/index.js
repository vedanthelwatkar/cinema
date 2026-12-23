'use strict';
const CODES = require('./codes');

class AppError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code one of errors/codes.js
   * @param {string} message safe, user-facing message
   * @param {object} [details] safe, structured details
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

class ValidationError extends AppError {
  constructor(message = 'Request validation failed.', details) {
    super(400, CODES.VALIDATION_ERROR, message, details);
  }
}
class UnauthenticatedError extends AppError {
  constructor(message = 'Authentication required.', code = CODES.UNAUTHENTICATED) {
    super(401, code, message);
  }
}
class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to do this.', code = CODES.FORBIDDEN) {
    super(403, code, message);
  }
}
class NotFoundError extends AppError {
  constructor(message = 'Not found.') {
    super(404, CODES.NOT_FOUND, message);
  }
}
class ConflictError extends AppError {
  constructor(code = CODES.CONFLICT, message = 'Conflict.', details) {
    super(409, code, message, details);
  }
}
class UnprocessableError extends AppError {
  constructor(code = CODES.UNPROCESSABLE, message = 'Request cannot be processed.', details) {
    super(422, code, message, details);
  }
}
class RateLimitedError extends AppError {
  constructor(message = 'Too many requests. Try again later.', retryAfterSeconds) {
    super(429, CODES.RATE_LIMITED, message);
    if (retryAfterSeconds) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * 503 with Retry-After (A5.2): the process or the database pool is saturated, or the request ran
 * out of time before it could start its next unit of work. Safe to retry; nothing was written
 * by the step that refused.
 */
class ServiceBusyError extends AppError {
  constructor(message = 'The service is busy. Try again shortly.', details, retryAfterSeconds = 1) {
    super(503, CODES.SERVICE_BUSY, message, details);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// A6.12: the shared builders for the errors every service raises the same way.
/** 400 VALIDATION_ERROR with field details (`[{ path, message, type }]`). */
const invalid = (details) => new ValidationError('Request validation failed.', details);
/** 400 VALIDATION_ERROR for one field. */
const fieldError = (path, message, type = 'any.invalid') => invalid([{ path, message, type }]);
/** 409 STALE_WRITE: the rowVersion the client sent is no longer current. */
const staleWrite = () =>
  new ConflictError(CODES.STALE_WRITE, 'Someone else changed this record. Reload it and try again.');

module.exports = {
  CODES,
  invalid,
  fieldError,
  staleWrite,
  ServiceBusyError,
  AppError,
  ValidationError,
  UnauthenticatedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  UnprocessableError,
  RateLimitedError,
};
