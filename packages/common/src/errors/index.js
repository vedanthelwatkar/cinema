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
  constructor(message = 'Too many requests. Try again later.') {
    super(429, CODES.RATE_LIMITED, message);
  }
}

module.exports = {
  CODES,
  AppError,
  ValidationError,
  UnauthenticatedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  UnprocessableError,
  RateLimitedError,
};
