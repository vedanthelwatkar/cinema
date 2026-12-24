'use strict';
// Field building blocks for master configs. Each field is { column, schema, ...flags }:
//   column     DB column (PascalCase)
//   schema     Joi schema for the value (presence is added by the master: required / optional+null)
//   required   must be present on create and update (PUT replaces the whole record)
//   search     included in the `q` LIKE search
//   sort       public sort key (field name) allowed in ?sort=
//   filter     exposed as an exact-match list filter (?<field>=)
//   ref        { model, scope: 'tenant'|'global' } → must exist (and be active when set or changed)
//   readOnly   returned but never accepted from the client (e.g. isSystem)
//   nullable   (readOnly fields) the returned value can be null, e.g. a trailer URL not set yet
//   default    value when omitted (NOT NULL columns with a default) instead of null
//   type       'decimal' | 'date' | 'time' (HH:MM) | 'json' (stored as text) for DTO conversion
//   derive     (value, input) → more columns saved together with this one
const Joi = require('joi');

const MAX_INT = 2147483647;

const id = () => Joi.number().integer().min(1).max(MAX_INT);
// No control or invisible format characters (zero-width space etc.): two names must not look
// identical while differing in bytes.
// SQL Server DATE/DATETIME2 start at year 1; nothing here predates 1900, so earlier is a typo.
const MIN_YEAR = 1900;
// No control, format (bidi overrides, zero-width space, BOM) or lone-surrogate characters, but
// ZWNJ/ZWJ stay: Indic and Urdu spelling and emoji sequences need them (A28 review).
const VISIBLE = /^(?:[^\p{Cc}\p{Cf}\p{Cs}]|\u200C|\u200D)*$/u;
const name = (max = 100) => Joi.string().trim().min(1).max(max).pattern(VISIBLE, 'visible characters');
const code = (max = 20) =>
  Joi.string()
    .trim()
    .uppercase()
    .max(max)
    .pattern(/^[A-Z0-9][A-Z0-9_-]*$/, 'code (letters, digits, - and _)');
const text = (max = 300) =>
  Joi.string()
    .trim()
    .max(max)
    // no invisible format characters and no control characters except tab and line breaks (A28)
    .pattern(/^(?:[^\p{Cc}\p{Cf}\p{Cs}]|\u200C|\u200D|[\t\n\r])*$/u, 'visible characters');
const hexColor = () =>
  Joi.string()
    .trim()
    .uppercase()
    .pattern(/^#[0-9A-F]{6}$/, '#RRGGBB');
/** Money in integer paise; by default at most ₹1,00,000. */
const paise = (max = 10000000) => Joi.number().integer().min(0).max(max);
const sortOrder = () => Joi.number().integer().min(0).max(32767);
const pincode = () =>
  Joi.string()
    .trim()
    .pattern(/^[1-9][0-9]{5}$/, 'six-digit PIN code');
const phone = () =>
  Joi.string()
    .trim()
    .max(20)
    .pattern(/^\+?[0-9][0-9 -]{5,18}$/, 'phone number');
const email = () => Joi.string().trim().lowercase().email({ tlds: false, allowUnicode: false }).max(254);
// Only the size here; the policy (auth/passwords.js) needs the user's email. Never trimmed.
const newPassword = () => Joi.string().min(1).max(200).required();
const url = () =>
  Joi.string()
    .trim()
    .max(300)
    .uri({ scheme: ['http', 'https'] });
const isoDate = () =>
  Joi.string()
    .trim()
    .pattern(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
    .custom((v, h) => {
      const d = new Date(`${v}T00:00:00Z`);
      const bad = Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v;
      return bad || d.getUTCFullYear() < MIN_YEAR ? h.error('any.invalid') : v;
    }, 'calendar date from 1900');
// An instant, never a wall time: the offset is required (Z or ±hh:mm), otherwise the server's own
// zone would decide what "10:00" means. Ordering and "not in the past" are checked by the service.
// (isoDate() is not used: it converts before other rules run, so a missing offset would pass.)
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
// Parts of an INSTANT, to check the written wall time is on the calendar: Date() would roll
// 31 February into March instead of refusing it (A20).
const PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/i;
const OFFSET = /([+-])(\d{2}):(\d{2})$/;
function onCalendar(v) {
  const [, y, mo, d, hh, mm, ss = '0'] = PARTS.exec(v);
  const n = [y, mo, d, hh, mm, ss].map(Number);
  const wall = new Date(Date.UTC(n[0], n[1] - 1, n[2], n[3], n[4], n[5]));
  wall.setUTCFullYear(n[0]); // Date.UTC maps years 0–99 to 1900–1999
  const o = OFFSET.exec(v);
  return (
    wall.getUTCFullYear() === n[0] &&
    wall.getUTCMonth() === n[1] - 1 &&
    wall.getUTCDate() === n[2] &&
    wall.getUTCHours() === n[3] &&
    wall.getUTCMinutes() === n[4] &&
    wall.getUTCSeconds() === n[5] &&
    (!o || (Number(o[2]) <= 14 && Number(o[3]) <= 59))
  );
}
const utc = () =>
  Joi.string()
    .trim()
    .max(40)
    .pattern(INSTANT, 'ISO 8601 instant with Z or ±hh:mm')
    .custom((v, h) => {
      const d = new Date(v);
      const year = d.getUTCFullYear();
      return Number.isNaN(d.getTime()) || !onCalendar(v) || year < MIN_YEAR || year >= 2100
        ? h.error('date.base')
        : d.toISOString();
    })
    .messages({ 'date.base': '{{#label}} must be a real date from 1900 to 2099' });

/** A comma-separated list of ids in a query (`?ids=3,8`), as an array. At most one page (100). */
const idList = () =>
  Joi.string()
    .trim()
    .pattern(/^[1-9]\d{0,9}(,[1-9]\d{0,9}){0,99}$/, 'up to 100 ids separated by commas')
    .custom((v, h) => {
      const ids = [...new Set(v.split(',').map(Number))];
      return ids.some((n) => n > MAX_INT) ? h.error('any.invalid') : ids;
    });

const rowVersion = () =>
  Joi.string()
    .pattern(/^[A-Za-z0-9+/]{11}=$/, 'rowVersion (base64 of 8 bytes)')
    .required();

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

module.exports = {
  newPassword,
  MAX_INT,
  id,
  idList,
  name,
  code,
  text,
  hexColor,
  sortOrder,
  pincode,
  phone,
  email,
  url,
  isoDate,
  utc,
  paise,
  rowVersion,
  toOpenApi,
};
