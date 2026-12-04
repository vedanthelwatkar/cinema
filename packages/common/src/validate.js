'use strict';
// validate({ params, query, body }) — Joi schemas; abortEarly false, stripUnknown, convert.
// Replaces req.params/query/body with the validated (stripped, converted) values.
const Joi = require('joi');
const { ValidationError } = require('./errors');

const OPTIONS = Object.freeze({ abortEarly: false, stripUnknown: true, convert: true });
const PARTS = ['params', 'query', 'body'];

function details(error, part) {
  return error.details.map((d) => ({
    path: [part, ...d.path].join('.'),
    message: d.message.replace(/"/g, ''),
    type: d.type,
  }));
}

function validate(schemas) {
  const compiled = {};
  for (const part of Object.keys(schemas)) {
    if (!PARTS.includes(part)) throw new Error(`validate(): unknown part "${part}"`);
    compiled[part] = Joi.isSchema(schemas[part]) ? schemas[part] : Joi.object(schemas[part]);
  }
  return function validateMiddleware(req, res, next) {
    const errors = [];
    const values = {};
    for (const part of PARTS) {
      if (!compiled[part]) continue;
      const input = req[part] === undefined ? {} : req[part];
      const { value, error } = compiled[part].validate(input, OPTIONS);
      if (error) errors.push(...details(error, part));
      else values[part] = value;
    }
    if (errors.length) return next(new ValidationError('Request validation failed.', errors));
    for (const part of Object.keys(values)) {
      // Express 5 exposes req.query/params via getters; define own writable props.
      Object.defineProperty(req, part, {
        value: values[part],
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    next();
  };
}

/** Express 5 re-parses req.query on every access; pin it so hpp/validate changes stick. */
function pinQuery() {
  return function pinQueryMiddleware(req, res, next) {
    const q = req.query;
    Object.defineProperty(req, 'query', { value: q, writable: true, configurable: true, enumerable: true });
    next();
  };
}

module.exports = { validate, pinQuery, VALIDATE_OPTIONS: OPTIONS };
