'use strict';
// Who is buying (D113). The services build the seller from the signed-in principal, never from the body.
const { inCinemaScope, cinemaScope, withTenant, getModels } = require('@cbp/db');
const { NotFoundError } = require('@cbp/common/errors');
const { SALE_SIDES } = require('@cbp/common/constants');

/**
 * @typedef {object} Seller
 * @property {'ONLINE'|'POS'} side
 * @property {number} salesChannelId
 * @property {number} [partnerId] exactly one of partnerId and guestSessionId; neither only to read shows and seat maps
 * @property {number} [guestSessionId]
 * @property {number[]|null} cinemaIds null = every cinema of the company
 * @property {number|null} [holdTtlSeconds] the partner key's own hold time
 */

/** Both owner columns, for a WHERE or an INSERT. A seller that isn't exactly one buyer is a bug, not a request error. */
function ownerOf({ side, partnerId = null, guestSessionId = null }) {
  if ((partnerId === null) === (guestSessionId === null))
    throw new Error('A seller is either a partner or a guest session');
  if (!Object.hasOwn(SALE_SIDES, side)) throw new Error('A seller needs its side');
  return { partnerId, guestSessionId };
}

/** The context with the seller's own cinemas: missing means none (fail closed). */
const scoped = (ctx, seller) => ({ ...ctx, cinemaIds: seller.cinemaIds });

/** The show, if it is one of the company's and in a cinema this seller may use; else 404. No lock. */
async function findShow(ctx, seller, showId, attributes) {
  const show = await getModels().Show.findOne({
    where: withTenant(ctx, { Id: showId, ...cinemaScope(scoped(ctx, seller)) }),
    attributes,
  });
  if (!show) throw new NotFoundError('Show not found.');
  return show;
}

const mayUseCinema = (ctx, seller, cinemaId) => inCinemaScope(scoped(ctx, seller), cinemaId);

module.exports = { ownerOf, scoped, findShow, mayUseCinema };
