'use strict';
// The website's side of the booking engine: it says who is selling and buying, @cbp/booking-core does the rest.
const { withTransaction, withDeadlockRetry, withTenant, getModels } = require('@cbp/db');
const { SALE_SIDES } = require('@cbp/common/constants');

const WEBSITE = 'WEB';

/** @param {{ booking: ReturnType<import('@cbp/booking-core').createBooking> }} deps */
function createBookingService({ booking }) {
  // A company's website channel is made with the company and can't be removed, so its id never changes. Whether it
  // may sell is asked by the engine every time.
  const channelIds = new Map();
  async function websiteChannel(ctx) {
    if (!channelIds.has(ctx.tenantId)) {
      const channel = await withTransaction(ctx, () =>
        getModels().SalesChannel.findOne({ where: withTenant(ctx, { Code: WEBSITE }), attributes: ['Id'] }),
      );
      if (!channel) throw new Error(`Company ${ctx.tenantId} has no ${WEBSITE} sales channel`);
      channelIds.set(ctx.tenantId, channel.Id);
    }
    return channelIds.get(ctx.tenantId);
  }

  /** The website as the seller, for the guest who is asking; without one it can only read. */
  const sellerOf = async (ctx) => ({
    side: SALE_SIDES.ONLINE,
    salesChannelId: await websiteChannel(ctx),
    ...(ctx.guestSessionId ? { guestSessionId: ctx.guestSessionId } : {}),
    cinemaIds: ctx.cinemaIds,
  });

  return {
    listShows: async (ctx, query) => booking.listShows(ctx, await sellerOf(ctx), query),
    showLayout: async (ctx, showId) => booking.showLayout(ctx, await sellerOf(ctx), showId),
    showStatus: async (ctx, showId) => booking.showStatus(ctx, await sellerOf(ctx), showId),
    getHold: async (ctx, holdId) => booking.getHold(ctx, await sellerOf(ctx), holdId),
    getBooking: async (ctx, bookingId) => booking.getBooking(ctx, await sellerOf(ctx), bookingId),
    /** @param {(fn: () => Promise<object>) => Promise<any>} answer opens the transaction and stores the answer in it */
    hold: async (ctx, input, answer) => booking.hold(ctx, await sellerOf(ctx), input, answer),
    async extend(ctx, holdId, answer) {
      const seller = await sellerOf(ctx);
      return withDeadlockRetry(() => answer(() => booking.extend(ctx, seller, holdId)));
    },
    async release(ctx, holdId, answer) {
      const seller = await sellerOf(ctx);
      return withDeadlockRetry(() => answer(() => booking.release(ctx, seller, holdId)));
    },
  };
}

module.exports = { createBookingService };
