'use strict';
// ?page=1&pageSize=25 (max 100) and ?sort=name | ?sort=-createdAt through a per-endpoint allow-list.
const Joi = require('joi');

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
// A5.6: SQL Server reads and discards every skipped row, so a deep OFFSET is a full scan paid per
// request. page × pageSize stays within this; deeper lists use a keyset cursor (cursorQuery).
const MAX_OFFSET_ROWS = 10000;

/**
 * Joi keys for a list endpoint's query.
 * @param {Record<string, string>} sortMap public sort key → column, e.g. { name: 'Name', createdAt: 'CreatedAtUtc' }
 * @param {string} defaultSort e.g. '-createdAt'
 */
function listQuery(sortMap, defaultSort) {
  const keys = Object.keys(sortMap);
  if (!keys.length) throw new Error('listQuery: empty sort allow-list');
  if (!keys.includes(defaultSort.replace(/^-/, '')))
    throw new Error('listQuery: default sort not in allow-list');
  const allowed = keys.flatMap((k) => [k, `-${k}`]);
  return {
    page: Joi.number()
      .integer()
      .min(1)
      .max(Joi.ref('pageSize', { adjust: (size) => Math.floor(MAX_OFFSET_ROWS / size) }))
      .default(1)
      .messages({ 'number.max': `"page" × "pageSize" must be at most ${MAX_OFFSET_ROWS}` }),
    pageSize: Joi.number().integer().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    sort: Joi.string()
      .valid(...allowed)
      .default(defaultSort),
  };
}

/** Validated query → Sequelize { limit, offset, order }. The column always comes from the allow-list. */
function toFindOptions({ page, pageSize, sort }, sortMap, tieBreaker = 'Id') {
  const desc = sort.startsWith('-');
  const key = desc ? sort.slice(1) : sort;
  // own keys only: 'constructor' or '__proto__' must not reach the prototype (A27)
  const column = Object.hasOwn(sortMap, key) ? sortMap[key] : undefined;
  if (!column) throw new Error(`toFindOptions: sort "${sort}" not in allow-list`);
  const order = [[column, desc ? 'DESC' : 'ASC']];
  if (column !== tieBreaker) order.push([tieBreaker, 'ASC']);
  return { limit: pageSize, offset: (page - 1) * pageSize, order };
}

// A49: keyset paging for append-only, newest-first lists (seat status history): the cursor is the
// last row's (time, id); the next page is a seek, not an OFFSET, and costs the same at any depth.
/** @param {{ at: Date, id: number|string }} row */
function encodeCursor({ at, id }) {
  return Buffer.from(JSON.stringify([at instanceof Date ? at.toISOString() : at, String(id)])).toString(
    'base64url',
  );
}

/** @returns {{ at: Date, id: number } | null} null when the text is not a cursor we issued (ids of up to
 * 15 digits, so they stay exact JS numbers) */
function decodeCursor(text) {
  try {
    const v = JSON.parse(Buffer.from(String(text), 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || !/^[1-9]\d{0,14}$/.test(v[1]))
      return null;
    const at = new Date(v[0]);
    if (Number.isNaN(at.getTime())) return null;
    return { at, id: Number(v[1]) };
  } catch {
    return null;
  }
}

/** Joi keys for a keyset list: ?pageSize=25&cursor=<opaque>. cursor validates to { at, id }. */
function cursorQuery() {
  return {
    pageSize: Joi.number().integer().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    cursor: Joi.string()
      .max(200)
      .custom((value, helpers) => decodeCursor(value) || helpers.error('any.invalid')),
  };
}

function pageResult(items, total, { page, pageSize }) {
  return { items, page, pageSize, total };
}

/** SQL Server LIKE has no backslash escape: wrap the wildcards %, _ and [ in brackets. */
function escapeLike(s) {
  return s.replace(/[%_[]/g, (c) => `[${c}]`);
}

module.exports = {
  escapeLike,
  listQuery,
  toFindOptions,
  pageResult,
  cursorQuery,
  encodeCursor,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_OFFSET_ROWS,
};
