'use strict';
// Cinema weekly operating hours: GET and PUT { rowVersion, items[] } on /cinemas/:id/operating-hours.
// The PUT replaces the week in one transaction and compare-and-sets the cinema's RowVersion.
// Cinema scope applies through master.findById (out of scope → 404). Times are cinema-local
// wall-clock "HH:MM"; closesAt ≤ opensAt means the cinema closes after midnight.
const { withTenant, getModels } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { rowVersionB64 } = require('../masters/createMasterService');

/** TIME comes back from tedious as a Date on 1970-01-01 UTC (or a string): → "HH:MM". */
function hhmm(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(11, 16);
  return String(v).slice(0, 5);
}

const toDto = (r) => ({
  dayOfWeek: r.DayOfWeek,
  isClosed: Boolean(r.IsClosed),
  opensAt: hhmm(r.OpensAt),
  closesAt: hhmm(r.ClosesAt),
});

function createCinemaHours(master) {
  async function load(ctx, cinemaId) {
    const rows = await getModels().CinemaOperatingHours.findAll({
      where: withTenant(ctx, { CinemaId: cinemaId }),
      attributes: ['Id', 'DayOfWeek', 'IsClosed', 'OpensAt', 'ClosesAt'],
      order: [['DayOfWeek', 'ASC']],
    });
    return rows.map((r) => toDto(r.get ? r.get({ plain: true }) : r));
  }

  async function get(ctx, cinemaId) {
    return master.read(ctx, async () => {
      const cinema = await master.findById(ctx, cinemaId, ['Id', 'RowVersion']);
      return {
        items: await load(ctx, cinemaId),
        rowVersion: rowVersionB64(cinema),
      };
    });
  }

  async function replace(ctx, cinemaId, { rowVersion, items }) {
    return master.write(ctx, 'operating-hours', async () => {
      const newRowVersion = await master.touch(ctx, cinemaId, rowVersion);
      const { CinemaOperatingHours } = getModels();
      const before = await load(ctx, cinemaId);
      await CinemaOperatingHours.destroy({ where: withTenant(ctx, { CinemaId: cinemaId }) });
      const rows = items.map((i) => ({
        TenantId: ctx.tenantId,
        CinemaId: cinemaId,
        DayOfWeek: i.dayOfWeek,
        IsClosed: i.isClosed,
        OpensAt: i.isClosed ? null : `${i.opensAt}:00`,
        ClosesAt: i.isClosed ? null : `${i.closesAt}:00`,
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      }));
      if (rows.length) await CinemaOperatingHours.bulkCreate(rows);
      // A57: the week as written, in load()'s order: no re-read of the rows just inserted.
      const after = rows.map(toDto).sort((a, b) => a.dayOfWeek - b.dayOfWeek);
      await audit(ctx, {
        action: 'MASTER_UPDATED',
        entity: 'CinemaOperatingHours',
        entityId: cinemaId,
        before: { items: before },
        after: { items: after },
      });
      return { items: after, rowVersion: newRowVersion };
    });
  }

  return { get, replace };
}

module.exports = { createCinemaHours, hhmm };
