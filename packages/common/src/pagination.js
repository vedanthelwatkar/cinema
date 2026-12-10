'use strict';
// ?page=1&pageSize=25 (max 100) and ?sort=name | ?sort=-createdAt through a per-endpoint allow-list.
const Joi = require('joi');

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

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
    page: Joi.number().integer().min(1).max(100000).default(1),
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

function pageResult(items, total, { page, pageSize }) {
  return { items, page, pageSize, total };
}

module.exports = { listQuery, toFindOptions, pageResult, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE };
