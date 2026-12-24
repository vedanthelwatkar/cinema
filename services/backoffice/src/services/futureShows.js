'use strict';
// "A future show" means the same everywhere (docs/backoffice.md → Scheduling, D97): not cancelled and not
// ended. A CLOSED show that hasn't ended still counts: people hold tickets for it.
const { withTenant, getModels, Op, LOCK } = require('@cbp/db');
const { ConflictError, CODES } = require('@cbp/common/errors');
const { SHOW_STATUS } = require('@cbp/common/constants');

/**
 * 409 IN_USE while a future show matches `where`. Call it after the compare-and-set of the row the shows
 * use: the locking read then waits for a show being saved and sees it (locks.js).
 * @param {object} where e.g. { MovieId: 7 }
 * @param {string} what sentence start, e.g. 'This film'
 * @param {object} [status] which of them count; every one by default
 */
async function assertNoFutureShows(ctx, where, what, status = { [Op.ne]: SHOW_STATUS.CANCELLED }) {
  const hit = await getModels().Show.findOne({
    where: withTenant(ctx, {
      ...where,
      Status: status,
      EndsAtUtc: { [Op.gt]: new Date() },
    }),
    attributes: ['Id'],
    ...LOCK.COMMITTED,
  });
  if (hit)
    throw new ConflictError(CODES.CONFLICT, `${what} has shows that are not over yet. Cancel them first.`, {
      reason: 'IN_USE',
      usedBy: 'show',
    });
}

module.exports = { assertNoFutureShows };
