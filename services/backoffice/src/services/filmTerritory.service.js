'use strict';
// FilmTerritory → State mapping, edited as one sub-resource (PUT replaces the set) in one
// transaction that compare-and-sets the parent's RowVersion (masters/createMasterService touch).
const { withTenant, getModels, Op } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { ValidationError } = require('@cbp/common/errors');
const { rowVersionB64 } = require('../masters/createMasterService');

function createFilmTerritoryStates(master) {
  async function load(ctx, id) {
    const { FilmTerritoryState } = getModels();
    const rows = await FilmTerritoryState.findAll({
      where: withTenant(ctx, { FilmTerritoryId: id }),
      attributes: ['StateId'],
      order: [['StateId', 'ASC']],
    });
    return rows.map((r) => r.StateId);
  }

  async function get(ctx, id) {
    return master.read(ctx, async () => {
      const parent = await master.findById(ctx, id, ['Id', 'RowVersion']);
      return { stateIds: await load(ctx, id), rowVersion: rowVersionB64(parent) };
    });
  }

  async function replace(ctx, id, { stateIds, rowVersion }) {
    return master.write(ctx, 'states', async () => {
      const newRowVersion = await master.touch(ctx, id, rowVersion);
      const { State, FilmTerritoryState } = getModels();
      const before = await load(ctx, id);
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
          throw new ValidationError(
            'Request validation failed.',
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
      return { stateIds: after, rowVersion: newRowVersion };
    });
  }

  return { get, replace };
}

module.exports = { createFilmTerritoryStates };
