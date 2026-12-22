'use strict';
const { isTenantWide, assertTenantWide } = require('./tenantWide');
// Film rebates (scope v2 3.5, D76, D86): per state and period, a tax-free flag or a rebate rate,
// saved whole with the movie's RowVersion like the other movie tabs. Every save answers "correct
// past bookings?": Yes recomputes ALL past bookings of the film
// from the rows now saved, with the client's rebate procedure in the same transaction, so the rebate
// and the correction are saved together or not at all. Until that procedure is connected (Q32),
// Yes is refused (422) and nothing is saved; it is never silently skipped.
const { withTenant, getModels, Op, withDeadlockRetry } = require('@cbp/db');
const { invalid, UnprocessableError, CODES } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { overlapDetails } = require('./periods');
const { addedInactive } = require('./addedRefs');
const { rowVersionB64 } = require('../masters/createMasterService');

/**
 * @param {ReturnType<import('../masters/createMasterService').createMasterService>} movies
 * @param {{ procedures: { hasRebate: boolean, correctRebates: Function } }} deps
 */
function createMovieRebates(movies, { procedures }) {
  const m = () => getModels();
  /** The correction reaches bookings of every cinema of the tenant. */
  const mayCorrect = isTenantWide;

  async function load(ctx, movieId) {
    const rows = await m().MovieRebate.findAll({
      where: withTenant(ctx, { MovieId: movieId }),
      attributes: ['StateId', 'BenefitType', 'RebateBp', 'FromDate', 'ToDate', 'NotificationRef', 'Remarks'],
      order: [
        ['StateId', 'ASC'],
        ['FromDate', 'ASC'],
      ],
    });
    if (!rows.length) return [];
    const states = await m().State.findAll({
      where: { Id: { [Op.in]: [...new Set(rows.map((r) => r.StateId))] } },
      attributes: ['Id', 'Name'],
    });
    const name = new Map(states.map((s) => [s.Id, s.Name]));
    const day = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
    return rows.map((r) => ({
      stateId: r.StateId,
      stateName: name.get(r.StateId) ?? null,
      benefitType: r.BenefitType,
      rebateBp: r.RebateBp ?? null,
      fromDate: day(r.FromDate),
      toDate: day(r.ToDate),
      notificationRef: r.NotificationRef ?? null,
      remarks: r.Remarks ?? null,
    }));
  }

  function getRebates(ctx, movieId) {
    return movies.read(ctx, async () => {
      const movie = await movies.findById(ctx, movieId, ['Id', 'RowVersion']);
      return {
        items: await load(ctx, movieId),
        correctionAvailable: procedures.hasRebate && mayCorrect(ctx),
        correctedBookings: null,
        rowVersion: rowVersionB64(movie),
      };
    });
  }

  /** States added by this save must be active; ones already on the movie may stay (as other tabs). */
  const stateDetails = (ctx, items, before) =>
    addedInactive(
      ctx,
      'State',
      items,
      'stateId',
      before.map((r) => r.stateId),
      (i) => `body.items.${i}.stateId`,
    );

  // A deadlock victim (the procedure may touch many bookings) is rolled back whole and retried.
  function replaceRebates(ctx, movieId, { rowVersion, items, correctPastBookings }) {
    return withDeadlockRetry(() =>
      movies.write(ctx, 'rebates', async () => {
        const newRowVersion = await movies.touch(ctx, movieId, rowVersion);
        // F10: rebates apply to every cinema of a state, like a tax policy (D87). After the
        // movie lookup, so another tenant's movie is still 404; the transaction rolls back.
        // This also covers correcting past bookings.
        assertTenantWide(ctx, 'Film rebates apply to every cinema of the state');
        if (correctPastBookings) {
          if (!procedures.hasRebate)
            throw new UnprocessableError(
              CODES.UNPROCESSABLE,
              'Past bookings cannot be corrected yet: the rebate procedure is not connected. Nothing was saved.',
              { reason: 'REBATE_NOT_CONFIGURED' },
            );
        }
        const before = await load(ctx, movieId);
        const details = [
          ...overlapDetails(items, 'stateId', 'state'),
          ...(await stateDetails(ctx, items, before)),
        ];
        if (details.length) throw invalid(details);
        await m().MovieRebate.destroy({ where: withTenant(ctx, { MovieId: movieId }) });
        if (items.length)
          await m().MovieRebate.bulkCreate(
            items.map((i) => ({
              TenantId: ctx.tenantId,
              MovieId: movieId,
              StateId: i.stateId,
              BenefitType: i.benefitType,
              RebateBp: i.rebateBp,
              FromDate: i.fromDate,
              ToDate: i.toDate,
              NotificationRef: i.notificationRef,
              Remarks: i.remarks,
              CreatedBy: ctx.userId,
            })),
          );
        const after = await load(ctx, movieId);
        const correctedBookings = correctPastBookings ? await procedures.correctRebates(ctx, movieId) : null;
        await audit(ctx, {
          action: 'MOVIE_REBATES_REPLACED',
          entity: 'Movie',
          entityId: movieId,
          before,
          after: { items: after, correctPastBookings, correctedBookings },
        });
        return {
          items: after,
          correctionAvailable: procedures.hasRebate && mayCorrect(ctx),
          correctedBookings,
          rowVersion: newRowVersion,
        };
      }),
    );
  }

  return { getRebates, replaceRebates };
}

module.exports = { createMovieRebates };
