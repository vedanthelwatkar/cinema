'use strict';
// A master config → everything derived from it: Joi schemas (list/get/create/update/toggle),
// sort + filter allow-lists, attribute list, DTO mapping. One source of truth for the
// validator, the service and the OpenAPI spec (masters/openapi.js).
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const { MODULES } = require('@cbp/common/constants');
const f = require('./fields');

const BASE_COLUMNS = ['Id', 'IsActive', 'RowVersion', 'CreatedAtUtc', 'UpdatedAtUtc'];
const BASE_SORT = { id: 'Id', updatedAt: 'UpdatedAtUtc' };

/** A TIME column as HH:MM (the driver returns a Date on 1970-01-01 UTC, or text). */
const timeText = (v) => (v instanceof Date ? v.toISOString().slice(11) : String(v)).slice(0, 5);

function presence(field) {
  if (field.required) return field.schema.required();
  // N6: a cleared input arrives as null; both mean "use the default". A switch can't be cleared, so null
  // stays a 400 there instead of turning something on; the same for a field where the default would be a guess
  // (notNull): leaving it out still gives the default.
  if (field.default !== undefined)
    return (
      field.notNull || field.schema.type === 'boolean' ? field.schema : field.schema.empty(null)
    ).default(field.default);
  return field.schema.allow(null).empty('').default(null);
}

/**
 * @param {object} config
 * @param {string} config.key        URL segment, e.g. 'areas'
 * @param {string} config.model      model name in @cbp/db
 * @param {string} config.entity     audit entity + OpenAPI schema name, e.g. 'Area'
 * @param {string} config.plural     operationId suffix for lists, e.g. 'Areas'
 * @param {'tenant'|'global'} [config.scope]
 * @param {string} [config.module]   permission module (default Masters)
 * @param {string[]} [config.readableWith] other modules whose read permission also opens the reads
 * @param {Record<string, object>} config.fields
 * @param {string} config.defaultSort
 * @param {boolean} [config.listByIds] the list also takes `?ids=3,8`: names for the rows of another page
 * @param {Record<string, string>} [config.unique] constraint name → field name (409 DUPLICATE details)
 * @param {Function} [config.beforeWrite] async (ctx, input, { op, existing }) → throws to refuse
 * @param {Function} [config.present] (ctx, dto) → what list and get answer this reader (masking)
 * @param {Function} [config.canSearch] (ctx, column) → whether q may match it for this reader: a
 *   masked column that can be searched can be guessed letter by letter
 * @param {Function} [config.scopeWhere]  (ctx) → extra where for every read/write (cinema scope)
 * @param {Array<{model: string, column: string, label: string}>} [config.usedBy] tenant tables
 *   whose active rows block deactivation (409 CONFLICT, reason IN_USE)
 * @param {Function} [config.beforeActivate] async (ctx, input, { op, existing }) → throws to refuse.
 *   Runs on activate, BEFORE the compare-and-set: read the rows it depends on with LOCK.HOLD.
 * @param {Function} [config.lockedChecks] async (ctx, input, { op, existing }) → throws to refuse.
 *   Runs AFTER the RowVersion compare-and-set (update, activate, deactivate), for "no child may
 *   depend on the old value" rules; read children with LOCK.COMMITTED (docs/database.md).
 * @param {Record<string, Function>} [config.foreignKeys] constraint name → () => AppError: a
 *   write that a foreign key refuses (SQL Server 547, e.g. a referenced composite key changing)
 *   answers with that error instead of a 500. Backstop for a check that raced.
 */
function defineMaster(config) {
  const scope = config.scope || 'tenant';
  const module = config.module || MODULES.Masters;
  if (!Object.prototype.hasOwnProperty.call(MODULES, module)) throw new Error(`master ${config.key}: module`);
  const fields = config.fields;
  for (const [k, fld] of Object.entries(fields)) {
    if (!fld.column || (!fld.readOnly && !Joi.isSchema(fld.schema)))
      throw new Error(`master ${config.key}: field ${k} needs column and schema`);
  }
  for (const k of Object.keys(config.files || {}))
    if (!fields[k]) throw new Error(`master ${config.key}: files.${k} is not a field`);
  const writable = Object.entries(fields).filter(([, fld]) => !fld.readOnly);

  const sortMap = { ...BASE_SORT };
  for (const [k, fld] of Object.entries(fields)) if (fld.sort) sortMap[k] = fld.column;
  if (!sortMap[config.defaultSort.replace(/^-/, '')]) throw new Error(`master ${config.key}: defaultSort`);

  const filters = Object.entries(fields).filter(([, fld]) => fld.filter);
  const searchColumns = Object.values(fields)
    .filter((fld) => fld.search)
    .map((fld) => fld.column);

  const body = Object.fromEntries(writable.map(([k, fld]) => [k, presence(fld)]));
  const idParam = { id: f.id().required() };

  const schemas = {
    list: {
      query: {
        ...listQuery(sortMap, config.defaultSort),
        q: Joi.string().trim().max(100).allow(''),
        isActive: Joi.boolean(),
        ...(config.listByIds ? { ids: f.idList() } : {}),
        ...Object.fromEntries(filters.map(([k, fld]) => [k, fld.schema])),
      },
    },
    get: { params: idParam },
    create: { body },
    update: { params: idParam, body: { ...body, rowVersion: f.rowVersion() } },
    toggle: { params: idParam, body: { rowVersion: f.rowVersion() } },
  };

  const attributes = [...BASE_COLUMNS, ...Object.values(fields).map((fld) => fld.column)];

  function fromDb(fld, v) {
    if (v === null || v === undefined) return null;
    if (fld.type === 'decimal') return Number(v);
    if (fld.type === 'json') return JSON.parse(v);
    if (fld.type === 'time') return timeText(v);
    if (fld.type === 'date')
      return typeof v === 'string' ? v.slice(0, 10) : new Date(v).toISOString().slice(0, 10);
    if (typeof v === 'boolean' || fld.type === 'boolean') return Boolean(v);
    return v;
  }

  function toDto(row) {
    const r = typeof row.get === 'function' ? row.get({ plain: true }) : row;
    const dto = { id: r.Id };
    for (const [k, fld] of Object.entries(fields)) dto[k] = fromDb(fld, r[fld.column]);
    dto.isActive = Boolean(r.IsActive);
    dto.rowVersion = r.RowVersion ? Buffer.from(r.RowVersion).toString('base64') : null;
    dto.createdAtUtc = new Date(r.CreatedAtUtc).toISOString();
    // The client's rows have no update time until somebody changes them (D100).
    dto.updatedAtUtc = new Date(r.UpdatedAtUtc || r.CreatedAtUtc).toISOString();
    return dto;
  }

  /** Validated body (field names) → column values for writable fields. */
  function toColumns(input) {
    const out = {};
    for (const [k, fld] of writable) {
      if (input[k] === undefined) continue;
      out[fld.column] = fld.type === 'json' ? JSON.stringify(input[k]) : input[k];
      if (fld.derive) Object.assign(out, fld.derive(input[k], input));
    }
    return out;
  }

  return Object.freeze({
    ...config,
    scope,
    module,
    fields,
    writable,
    sortMap,
    filters,
    searchColumns,
    schemas,
    attributes,
    toDto,
    toColumns,
    unique: config.unique || {},
  });
}

module.exports = { defineMaster, timeText, BASE_COLUMNS };
