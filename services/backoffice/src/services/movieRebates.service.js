'use strict';
// Film rebates (scope v2 3.5, D76, D86): per state and period, a tax-free flag or a rebate rate,
// saved whole with the movie's RowVersion like the other movie tabs. Every save answers "correct
// past bookings?": Yes recomputes ALL past bookings of the film
// from the rows now saved, with the client's rebate procedure in the same transaction, so the rebate
// and the correction are saved together or not at all. Until that procedure is connected (Q32),
// Yes is refused (422) and nothing is saved; it is never silently skipped.
const { withTenant, getModels, Op, withDeadlockRetry } = require('@cbp/db');
const { invalid, ForbiddenError, UnprocessableError, CODES } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { overlapDetails } = require('./periods');

/**
 * @param {ReturnType<import('../masters/createMasterService').createMasterService>} movies
 * @param {{ procedures: { hasRebate: boolean, correctRebates: Function } }} deps
 */
function createMovieRebates(movies, { procedures }) {
  const m = () => getModels();
  /** The correction reaches bookings of every cinema of the tenant. */
  const mayCorrect = (ctx) => ctx.cinemaIds === null;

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
        rowVersion: Buffer.from(movie.RowVersion).toString('base64'),
      };
    });
  }

  /** States added by this save must be active; ones already on the movie may stay (as other tabs). */
  async function stateDetails(items, before) {
    const had = new Set(before.map((r) => r.stateId));
    const added = [...new Set(items.map((i) => i.stateId).filter((id) => !had.has(id)))];
    if (!added.length) return [];
    const rows = await m().State.findAll({
      where: { Id: { [Op.in]: added }, IsActive: true },
      attributes: ['Id'],
    });
    const ok = new Set([...had, ...rows.map((r) => r.Id)]);
    return items.flatMap((it, i) =>
      ok.has(it.stateId)
        ? []
        : [
            {
              path: `body.items.${i}.stateId`,
              message: 'does not exist or is inactive',
              type: 'ref.invalid',
            },
          ],
    );
  }

  // A deadlock victim (the procedure may touch many bookings) is rolled back whole and retried.
  function replaceRebates(ctx, movieId, { rowVersion, items, correctPastBookings }) {
    return withDeadlockRetry(() =>
      movies.write(ctx, 'rebates', async () => {
        const newRowVersion = await movies.touch(ctx, movieId, rowVersion);
        if (correctPastBookings) {
          if (!mayCorrect(ctx))
            throw new ForbiddenError('Only staff with access to every cinema can correct past bookings.');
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
          ...(await stateDetails(items, before)),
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
