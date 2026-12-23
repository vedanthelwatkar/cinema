'use strict';
// Generic master service (docs/backoffice.md → Masters). Tenant masters run every read and
// write in withTransaction(ctx) with withTenant(); global masters are read by any staff user
// without a tenant context (no RLS on them) and written only by platform admins under
// withSystemContext. Writes are compare-and-set on RowVersion (409 STALE_WRITE) and audited in
// the same transaction. Rows are never hard-deleted: activate/deactivate toggles IsActive.
//
// Concurrency (docs/database.md → Querying rules, "parent active / child absent"): tenant refs
// are read with LOCK.HOLD, so a write that depends on a parent holds a shared lock on it to
// commit. Deactivation and config.lockedChecks run AFTER the RowVersion compare-and-set (which
// holds the X lock) and read children with LOCK.COMMITTED; a hit throws and rolls back.
const {
  withTransaction,
  // tenancy-check: allow imported for global masters only (platform admins, checked where it is called)
  withSystemContext,
  withTenant,
  getModels,
  Op,
  LOCK,
  UniqueConstraintError,
} = require('@cbp/db');
const { escapeLike } = require('@cbp/common/pagination');
const {
  staleWrite,
  NotFoundError,
  ConflictError,
  ValidationError,
  ForbiddenError,
  CODES,
} = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const { assertFilesExist, assertStillStored, dropUnreferencedAfterCommit } = require('../files');

function rowVersionOf(row) {
  const r = typeof row.get === 'function' ? row.get({ plain: true }) : row;
  return r.RowVersion ? Buffer.from(r.RowVersion) : null;
}

/** The rowVersion the API returns. */
const rowVersionB64 = (row) => rowVersionOf(row).toString('base64');

/** A write refused by a foreign key the config names (547; Sequelize's mssql parser doesn't
 * recognise every variant, e.g. an UPDATE that breaks a REFERENCE constraint). */
function foreignKeyError(config, err) {
  if (!config.foreignKeys) return null;
  const parent = err.parent || err.original || {};
  if (parent.number !== 547 && err.name !== 'SequelizeForeignKeyConstraintError') return null;
  const text = String(parent.message || err.message || '');
  const hit = Object.keys(config.foreignKeys).find((name) => text.includes(`"${name}"`));
  return hit ? config.foreignKeys[hit]() : null;
}

function duplicateError(config, err) {
  const text = String((err.parent && err.parent.message) || err.message || '');
  const hit = Object.keys(config.unique).find((name) => text.includes(name));
  const field = hit ? config.unique[hit] : 'unknown';
  return new ConflictError(CODES.DUPLICATE, `This ${field} is already in use.`, { field });
}

/**
 * @param {ReturnType<import('./defineMaster').defineMaster>} config
 */
function createMasterService(config) {
  const isTenant = config.scope === 'tenant';
  const model = () => getModels()[config.model];
  const auditAction = (verb) => `MASTER_${verb}`;

  /** Base where: tenant (and cinema scope) for tenant masters, nothing for global ones. */
  function baseWhere(ctx, extra = {}) {
    if (!isTenant) return { ...extra };
    const scoped = config.scopeWhere ? config.scopeWhere(ctx) : {};
    // AND, never spread: the scope may filter the same column as the caller (cinemaScope on
    // dbo.Cinema filters Id), and a spread would let { Id } silently replace the restriction.
    if (!Object.keys(scoped).length) return withTenant(ctx, { ...extra });
    return withTenant(ctx, { ...extra, [Op.and]: [scoped] });
  }

  function read(ctx, fn) {
    return isTenant ? withTransaction(ctx, fn) : fn();
  }

  function write(ctx, op, fn) {
    if (isTenant) return withTransaction(ctx, fn);
    // second wall behind requirePlatformAdmin(): a mis-mounted route is a 403, not a 500 (A3.1)
    if (!ctx.isPlatformAdmin)
      throw new ForbiddenError('Only platform administrators can change global masters.');
    // tenancy-check: allow global masters, platform admins only (checked just above)
    return withSystemContext(`platform:masters:${config.key}:${op}`, fn);
  }

  async function findById(ctx, id, attributes = config.attributes) {
    const row = await model().findOne({ where: baseWhere(ctx, { Id: id }), attributes });
    if (!row) throw new NotFoundError();
    return row;
  }

  /**
   * Every ref field that is set (and changed, on update) must exist and be active. Tenant refs
   * are read with a shared lock held to commit, so the parent can't be deactivated under us;
   * global refs (City, TimeZone…) stay unlocked: tenants can't deactivate them.
   */
  async function checkRefs(ctx, input, existing) {
    const details = [];
    for (const [k, fld] of Object.entries(config.fields)) {
      if (!fld.ref || input[k] === null || input[k] === undefined) continue;
      if (existing && existing[fld.column] === input[k]) continue;
      const Ref = getModels()[fld.ref.model];
      const where = { Id: input[k], IsActive: true };
      const tenantRef = fld.ref.scope === 'tenant';
      const row = await Ref.findOne({
        where: tenantRef ? withTenant(ctx, where) : where,
        attributes: ['Id'],
        ...(tenantRef ? LOCK.HOLD : {}),
      });
      if (!row)
        details.push({ path: `body.${k}`, message: 'does not exist or is inactive', type: 'ref.invalid' });
    }
    if (details.length) throw new ValidationError('Request validation failed.', details);
  }

  /**
   * Reactivation: every tenant ref the record holds now must still be active (a brand can't come
   * back while its company is inactive). Same HOLD reads as checkRefs; global refs are not
   * re-checked (retiring them never strands tenant rows, D39c). 409 CONFLICT, REF_INACTIVE.
   */
  async function checkCurrentRefs(ctx, existing) {
    const current = {};
    for (const [k, fld] of Object.entries(config.fields))
      if (fld.ref && fld.ref.scope === 'tenant') current[k] = existing[fld.column];
    try {
      await checkRefs(ctx, current, null);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      const field = err.details[0].path.replace(/^body\./, '');
      throw new ConflictError(
        CODES.CONFLICT,
        `This ${config.entity} uses an inactive ${field.replace(/Id$/, '')}. Reactivate that first.`,
        { reason: 'REF_INACTIVE', field },
      );
    }
  }

  /** What this reader may see of the row (config.present); writers always get it whole. */
  const present = (ctx, row) => {
    const dto = config.toDto(row);
    return config.present ? config.present(ctx, dto) : dto;
  };

  async function list(ctx, query) {
    return read(ctx, async () => {
      const where = {};
      if (query.isActive !== undefined) where.IsActive = query.isActive;
      if (query.ids) where.Id = { [Op.in]: query.ids };
      for (const [k, fld] of config.filters) if (query[k] !== undefined) where[fld.column] = query[k];
      const searched = config.searchColumns.filter((c) => !config.canSearch || config.canSearch(ctx, c));
      if (query.q && searched.length) {
        const like = `%${escapeLike(query.q)}%`;
        where[Op.or] = searched.map((c) => ({ [c]: { [Op.like]: like } }));
      }
      const { rows, count } = await model().findAndCountAll({
        where: baseWhere(ctx, where),
        attributes: config.attributes,
        ...toFindOptions(query, config.sortMap),
      });
      return pageResult(
        rows.map((row) => present(ctx, row)),
        count,
        query,
      );
    });
  }

  async function get(ctx, id) {
    return read(ctx, async () => present(ctx, await findById(ctx, id)));
  }

  /** Stored-file fields (config.files: field → entity) this write points somewhere new. */
  function newFileRefs(input, current) {
    if (!config.files) return [];
    return Object.keys(config.files)
      .filter((k) => input[k] && (!current || current[config.fields[k].column] !== input[k]))
      .map((k) => ({ path: `body.${k}`, rel: input[k], entity: config.files[k] }));
  }
  /** Files the saved row no longer names: deleted after the commit if nothing else uses them. */
  function dropReplacedFiles(ctx, input, existing) {
    if (!config.files) return Promise.resolve();
    const old = Object.keys(config.files)
      .filter((k) => existing[config.fields[k].column] && existing[config.fields[k].column] !== input[k])
      .map((k) => existing[config.fields[k].column]);
    return dropUnreferencedAfterCommit(ctx, old);
  }

  async function create(ctx, input) {
    if (config.canCreate) config.canCreate(ctx);
    await assertFilesExist(ctx, newFileRefs(input, null));
    try {
      return await write(ctx, 'create', async () => {
        await checkRefs(ctx, input, null);
        if (config.beforeWrite) await config.beforeWrite(ctx, input, { op: 'create', existing: null });
        const serverDefaults = Object.fromEntries(
          Object.values(config.fields)
            .filter((fld) => fld.readOnly && fld.default !== undefined)
            .map((fld) => [fld.column, fld.default]),
        );
        const values = {
          ...config.toColumns(input),
          ...serverDefaults,
          ...(isTenant ? { TenantId: ctx.tenantId } : {}),
          IsActive: true,
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        };
        const created = await model().create(values, { fields: Object.keys(values) });
        await assertStillStored(newFileRefs(input, null));
        const dto = config.toDto(await findById(ctx, created.Id));
        await audit(ctx, {
          action: auditAction('CREATED'),
          entity: config.entity,
          entityId: dto.id,
          after: dto,
        });
        if (config.afterWrite) await config.afterWrite(ctx, input, { op: 'create', id: dto.id });
        return dto;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw duplicateError(config, err);
      throw foreignKeyError(config, err) || err;
    }
  }

  /** CAS update on RowVersion. 0 rows after the existence check → someone else wrote first. */
  async function casUpdate(ctx, id, rowVersion, values) {
    const [n] = await model().update(
      { ...values, UpdatedBy: ctx.userId },
      {
        where: baseWhere(ctx, { Id: id, RowVersion: rowVersion }),
        fields: [...Object.keys(values), 'UpdatedBy', 'UpdatedAtUtc'],
      },
    );
    if (n !== 1) throw staleWrite();
  }

  async function update(ctx, id, input) {
    const rowVersion = Buffer.from(input.rowVersion, 'base64');
    if (config.files) {
      // outside the transaction: a filesystem check never holds row locks (A3.6)
      const cols = Object.keys(config.files).map((k) => config.fields[k].column);
      const current = await read(ctx, () => findById(ctx, id, ['Id', ...cols]));
      await assertFilesExist(ctx, newFileRefs(input, current.get({ plain: true })));
    }
    try {
      return await write(ctx, 'update', async () => {
        const existingRow = await findById(ctx, id);
        const existing = existingRow.get({ plain: true });
        if (!rowVersion.equals(rowVersionOf(existingRow))) throw staleWrite();
        await checkRefs(ctx, input, existing);
        if (config.beforeWrite) await config.beforeWrite(ctx, input, { op: 'update', existing });
        await casUpdate(ctx, id, rowVersion, config.toColumns(input));
        await assertStillStored(newFileRefs(input, existing));
        await dropReplacedFiles(ctx, input, existing);
        if (config.lockedChecks) await config.lockedChecks(ctx, input, { op: 'update', existing });
        const before = config.toDto(existingRow);
        const dto = config.toDto(await findById(ctx, id));
        await audit(ctx, {
          action: auditAction('UPDATED'),
          entity: config.entity,
          entityId: id,
          before,
          after: dto,
        });
        return dto;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw duplicateError(config, err);
      throw foreignKeyError(config, err) || err;
    }
  }

  /**
   * Deactivating is refused while an active row of the same tenant still references this one
   * (config.usedBy), e.g. a company with active cinemas: 409 CONFLICT, reason IN_USE. One
   * indexed lookup per dependent table. Runs after the CAS (X lock on this row) with locking
   * reads, so it sees every committed child and waits for in-flight ones.
   */
  async function assertNotInUse(ctx, id) {
    if (!isTenant || !config.usedBy) return;
    for (const dep of config.usedBy) {
      const hit = await getModels()[dep.model].findOne({
        where: withTenant(ctx, { [dep.column]: id, IsActive: true }),
        attributes: ['Id'],
        ...LOCK.COMMITTED,
      });
      if (hit)
        throw new ConflictError(
          CODES.CONFLICT,
          `This ${config.entity} is used by an active ${dep.label}. Deactivate or re-point that first.`,
          { reason: 'IN_USE', usedBy: dep.label },
        );
    }
  }

  async function setActive(ctx, id, { rowVersion: rv }, active) {
    const rowVersion = Buffer.from(rv, 'base64');
    const op = active ? 'activate' : 'deactivate';
    return write(ctx, op, async () => {
      const existingRow = await findById(ctx, id);
      const existing = existingRow.get({ plain: true });
      if (!rowVersion.equals(rowVersionOf(existingRow))) throw staleWrite();
      if (config.beforeWrite) await config.beforeWrite(ctx, {}, { op, existing });
      // Reactivation: refs read with HOLDLOCK BEFORE the CAS, in the same order a ref's own
      // deactivation takes them (A4.19): no lock cycle between the two.
      if (active) await checkCurrentRefs(ctx, existing);
      if (active && config.beforeActivate) await config.beforeActivate(ctx, {}, { op, existing });
      // CAS first: the X lock makes concurrent child writers (LOCK.HOLD on this row) wait, and
      // the check below then sees every child that committed before us.
      await casUpdate(ctx, id, rowVersion, { IsActive: active });
      if (!active) await assertNotInUse(ctx, id);
      if (config.lockedChecks) await config.lockedChecks(ctx, {}, { op, existing });
      const dto = config.toDto(await findById(ctx, id));
      await audit(ctx, {
        action: auditAction(active ? 'ACTIVATED' : 'DEACTIVATED'),
        entity: config.entity,
        entityId: id,
        before: { isActive: Boolean(existing.IsActive) },
        after: { isActive: active },
      });
      return dto;
    });
  }

  /**
   * Sub-resource saves (one transaction per tab): compare-and-set the parent's RowVersion and
   * bump it, so two admins editing the same tab can't overwrite each other. Call inside write().
   * Returns the parent's new rowVersion (base64).
   */
  /**
   * Compare-and-set the parent's RowVersion for a tab save (optionally writing a few of its own
   * columns in the same UPDATE, e.g. a movie's TrailerUrl from the media tab). Returns the new one.
   */
  async function touch(ctx, id, rv, values = {}) {
    const rowVersion = Buffer.from(rv, 'base64');
    // A54/R20: one statement on the happy path: compare-and-set, and the new RowVersion comes
    // back through OUTPUT INSERTED. Only a miss reads again, to tell 404 from 409 stale.
    const [n, rows] = await model().update(
      { ...values, UpdatedBy: ctx.userId },
      {
        where: baseWhere(ctx, { Id: id, RowVersion: rowVersion }),
        fields: [...Object.keys(values), 'UpdatedBy', 'UpdatedAtUtc'],
        returning: ['RowVersion'],
      },
    );
    if (n !== 1) {
      await findById(ctx, id, ['Id']);
      throw staleWrite();
    }
    return rowVersionB64(rows[0]);
  }

  return { config, list, get, create, update, setActive, touch, findById, baseWhere, read, write };
}

module.exports = { createMasterService, duplicateError, foreignKeyError, rowVersionOf, rowVersionB64 };
