'use strict';

class TaxError extends Error {
  /** @param {string} code @param {string} message @param {object} [details] */
  constructor(code, message, details) {
    super(message);
    this.name = 'TaxError';
    this.code = code;
    this.details = details;
  }
}

module.exports = { TaxError };
