'use strict';
// Which states a film territory covers. The territories are one list for every company (D101); the
// mapping is each company's own, so saving it must not touch the shared row. PUT replaces the set in
// one transaction. `rowVersion` is therefore a fingerprint of the saved set, not the territory's: a save
// made from an older set gets 409 STALE_WRITE, as with every other tab.
const crypto = require('node:crypto');
const { withTransaction, withDeadlockRetry, withTenant, getModels, Op, LOCK } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { NotFoundError, invalid, staleWrite } = require('@cbp/common/errors');
const { assertTenantWide } = require('./tenantWide');

const version = (stateIds) =>
  crypto.createHash('sha256').update(stateIds.join(',')).digest().subarray(0, 8).toString('base64');

function createFilmTerritoryStates() {
  async function load(ctx, id, lock = {}) {
    const { FilmTerritory, FilmTerritoryState } = getModels();
    if (!(await FilmTerritory.findOne({ where: { Id: id }, attributes: ['Id'] }))) throw new NotFoundError();
    const rows = await FilmTerritoryState.findAll({
      where: withTenant(ctx, { FilmTerritoryId: id }),
      attributes: ['StateId'],
      order: [['StateId', 'ASC']],
      ...lock,
    });
    return rows.map((r) => r.StateId);
  }

  function get(ctx, id) {
    return withTransaction(ctx, async () => {
      const stateIds = await load(ctx, id);
      return { stateIds, rowVersion: version(stateIds) };
    });
  }

  // Two saves of one mapping both hold the range they read, so one becomes a deadlock victim: retried,
  // it sees the other's set and gets the 409.
  function replace(ctx, id, { stateIds, rowVersion }) {
    return withDeadlockRetry(() =>
      withTransaction(ctx, async () => {
        const { State, FilmTerritoryState } = getModels();
        const before = await load(ctx, id, LOCK.HOLD);
        assertTenantWide(ctx, 'Film territories apply to every cinema'); // D105, after the 404
        if (version(before) !== rowVersion) throw staleWrite();
        if (stateIds.length) {
          const found = await State.findAll({
            where: { Id: { [Op.in]: stateIds } },
            attributes: ['Id', 'IsActive'],
          });
          // States already mapped stay valid if retired since; newly added ones must be active.
          const kept = new Set(before);
          const ok = new Set(found.filter((st) => st.IsActive || kept.has(st.Id)).map((st) => st.Id));
          const bad = stateIds.map((s, i) => [s, i]).filter(([s]) => !ok.has(s));
          if (bad.length)
            throw invalid(
              bad.map(([, i]) => ({
                path: `body.stateIds.${i}`,
                message: 'does not exist or is inactive',
                type: 'ref.invalid',
              })),
            );
        }
        await FilmTerritoryState.destroy({ where: withTenant(ctx, { FilmTerritoryId: id }) });
        if (stateIds.length)
          await FilmTerritoryState.bulkCreate(
            stateIds.map((StateId) => ({
              TenantId: ctx.tenantId,
              FilmTerritoryId: id,
              StateId,
              CreatedBy: ctx.userId,
            })),
          );
        const after = [...stateIds].sort((a, b) => a - b);
        await audit(ctx, {
          action: 'MASTER_UPDATED',
          entity: 'FilmTerritoryState',
          entityId: id,
          before: { stateIds: before },
          after: { stateIds: after },
        });
        return { stateIds: after, rowVersion: version(after) };
      }),
    );
  }

  return { get, replace };
}

module.exports = { createFilmTerritoryStates };
