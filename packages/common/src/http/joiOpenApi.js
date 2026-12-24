'use strict';
// Small pieces every generated OpenAPI file is made of: a Joi schema as OpenAPI, and references to components.
const Joi = require('joi');

/**
 * Minimal Joi → OpenAPI conversion for the schemas built above (string/number/boolean/array/
 * object with min/max/length/pattern/valid/email/uri, positive/greater/less, unique). Keeps the
 * spec in step with the validator.
 */
function toOpenApi(schema) {
  const d = Joi.isSchema(schema) ? schema.describe() : schema;
  const out = {};
  const rules = d.rules || [];
  const rule = (n) => rules.find((r) => r.name === n);
  if (d.allow && d.allow.length && d.type !== 'any') {
    const enumValues = d.allow.filter((v) => v !== null && v !== '');
    if (d.flags && d.flags.only) out.enum = enumValues;
  }
  switch (d.type) {
    case 'string': {
      out.type = 'string';
      const min = rule('min');
      const max = rule('max');
      const length = rule('length');
      if (min) out.minLength = min.args.limit;
      if (max) out.maxLength = max.args.limit;
      if (length) out.minLength = out.maxLength = length.args.limit;
      const pattern = rule('pattern');
      if (pattern && pattern.args.regex) out.pattern = pattern.args.regex.replace(/^\/|\/[a-z]*$/g, '');
      if (rule('email')) out.format = 'email';
      if (rule('uri')) out.format = 'uri';
      break;
    }
    case 'number': {
      out.type = rule('integer') ? 'integer' : 'number';
      const min = rule('min');
      const max = rule('max');
      // a Joi.ref limit (toPaise ≥ fromPaise) has no OpenAPI form; the server checks it
      const num = (r) => (r && typeof r.args.limit === 'number' ? r.args.limit : null);
      if (num(min) !== null) out.minimum = num(min);
      if (num(max) !== null) out.maximum = num(max);
      // exclusive bounds: OpenAPI 3.0 booleans; an integer's become the next whole number
      const lower =
        num(rule('greater')) !== null
          ? num(rule('greater'))
          : rule('sign')?.args.sign === 'positive'
            ? 0
            : null;
      const upper =
        num(rule('less')) !== null ? num(rule('less')) : rule('sign')?.args.sign === 'negative' ? 0 : null;
      if (lower !== null) {
        if (out.type === 'integer') out.minimum = Math.floor(lower) + 1;
        else Object.assign(out, { minimum: lower, exclusiveMinimum: true });
      }
      if (upper !== null) {
        if (out.type === 'integer') out.maximum = Math.ceil(upper) - 1;
        else Object.assign(out, { maximum: upper, exclusiveMaximum: true });
      }
      break;
    }
    case 'boolean':
      out.type = 'boolean';
      break;
    case 'array': {
      out.type = 'array';
      out.items = d.items && d.items[0] ? toOpenApi(d.items[0]) : {};
      const min = rule('min');
      const max = rule('max');
      const length = rule('length');
      if (min) out.minItems = min.args.limit;
      if (max) out.maxItems = max.args.limit;
      if (length) out.minItems = out.maxItems = length.args.limit;
      if (rule('unique')) out.uniqueItems = true;
      break;
    }
    case 'object': {
      out.type = 'object';
      out.properties = {};
      const required = [];
      for (const [k, v] of Object.entries(d.keys || {})) {
        out.properties[k] = toOpenApi(v);
        if (v.flags && v.flags.presence === 'required') required.push(k);
      }
      if (required.length) out.required = required;
      break;
    }
    default:
      break;
  }
  if (d.flags && d.flags.default !== undefined && typeof d.flags.default !== 'function')
    out.default = d.flags.default;
  if (d.allow && d.allow.includes(null)) out.nullable = true;
  return out;
}

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema) => ({ content: { 'application/json': { schema } } });
const err = (name) => ({ $ref: `#/components/responses/${name}` });

module.exports = { toOpenApi, ref, json, err };
