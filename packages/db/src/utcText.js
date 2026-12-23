'use strict';
// F1 (D88): one rule for every Date that reaches SQL text or a bound parameter. DATETIME2 has no
// zone, so the value must already be UTC: ISO 8601 with 'T', milliseconds, no zone letter
// ('2026-12-25T10:00:00.000'). Unambiguous under every DATEFORMAT/language setting (A4.23).
//
// Why a wrapper is needed: Sequelize formats a Date in `replacements` with the process's own time
// zone and an offset ('2026-12-25 15:30:00.000 +05:30'), ignoring the instance's `timezone`
// option, and DATETIME2 drops the offset: on a server in IST the stored time is 5h30 late. A Date
// in `bind` goes to tedious as NVarChar with its local toString(). Models are not affected:
// they follow the instance's `timezone`, which is UTC (types.js).

/** @param {Date|string|number} d */
function utcText(d) {
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) throw new TypeError('Invalid date for SQL');
  return date.toISOString().slice(0, 23);
}

const convert = (v) => (v instanceof Date ? utcText(v) : Array.isArray(v) ? v.map(convert) : v);

/** Copy of replacements/bind (object or array) with every Date (also inside arrays) as UTC text. */
function datesToUtcText(values) {
  if (!values || typeof values !== 'object') return values;
  if (Array.isArray(values)) return values.map(convert);
  const out = {};
  for (const [k, v] of Object.entries(values)) out[k] = convert(v);
  return out;
}

/** Make `sequelize.query` convert Dates in `replacements` and `bind` before Sequelize sees them. */
function installUtcQuery(sequelize) {
  const query = sequelize.query.bind(sequelize);
  const convertIn = (o, keys) => {
    if (!o || typeof o !== 'object' || !keys.some((k) => o[k])) return o;
    const copy = { ...o };
    for (const k of keys) if (copy[k]) copy[k] = datesToUtcText(copy[k]);
    return copy;
  };
  // async: an invalid Date rejects like any other query error. `sql` may also be an object that
  // carries its own values ({ query, values } or { query, bind }).
  sequelize.query = async (sql, options) =>
    query(convertIn(sql, ['values', 'bind']), convertIn(options, ['replacements', 'bind']));
  return sequelize;
}

module.exports = { utcText, datesToUtcText, installUtcQuery };
