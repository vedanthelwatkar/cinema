'use strict';
// Quote, then claim, in the only order that is safe (docs/booking-engine.md → Prices and tax). It lives here so
// that no service can get it wrong. Each reason to try again has its own small number of tries.
const { withTransaction, withDeadlockRetry, UniqueConstraintError } = require('@cbp/db');
const { rows } = require('./query');
const { ownerOf } = require('./seller');
const { SALE_SIDES } = require('@cbp/common/constants');
const { ServiceBusyError } = require('@cbp/common/errors');
const { QuoteChangedError, QuotaFullError, SeatsTakenError } = require('./claim');
const { expireShowHolds } = require('./expiry');

const ONE_ACTIVE_HOLD = 'UQ_SeatHold_TenantId_ShowId_GuestSessionId_Active';

/** Holds of one guest at the same moment: this one lost, and replaces the other when it runs again. */
const lostToOwnHold = (err) =>
  err instanceof UniqueConstraintError &&
  [err.message, err.parent?.message].some((m) => m?.includes(ONE_ACTIVE_HOLD));

// Which of the asked seats can't be had, for the message only. The guest's own seats don't count.
const REFUSED_SEATS_SQL = `SELECT s.Id, s.Label
  FROM OPENJSON($seatIds) WITH (SeatId BIGINT '$') x
  JOIN dbo.ShowSeat ss ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
  JOIN dbo.Seat s ON s.TenantId = ss.TenantId AND s.Id = ss.SeatId
  LEFT JOIN dbo.SeatHold h ON h.TenantId = ss.TenantId AND h.Id = ss.HoldId
 WHERE ss.TenantId = $tenantId
   AND (ss.Status = 'BOOKED' OR ss.SeatBlockId IS NOT NULL OR ($online = 1 AND ss.BlockedOnline = 1) OR ($online = 0 AND ss.BlockedPos = 1)
     OR (ss.Status = 'HELD' AND ss.HoldExpiresAtUtc >= SYSUTCDATETIME() AND ($guestSessionId IS NULL OR ISNULL(h.GuestSessionId, 0) <> $guestSessionId)))
 ORDER BY s.Id;`;

const refusedSeats = (ctx, seller, { showId, seats }) =>
  withTransaction(ctx, async () => {
    const list = await rows(REFUSED_SEATS_SQL, {
      tenantId: ctx.tenantId,
      showId,
      seatIds: JSON.stringify(seats.map((s) => s.seatId)),
      online: seller.side === SALE_SIDES.ONLINE ? 1 : 0,
      guestSessionId: ownerOf(seller).guestSessionId,
    });
    return list.map((r) => ({ seatId: Number(r.Id), label: r.Label }));
  });

/** @param {{ quote: Function, claim: Function }} deps */
function createHold({ quote, claim }) {
  /**
   * Hold seats for a buyer.
   * @param {object} ctx
   * @param {import('./seller').Seller} seller
   * @param {{ showId: number, seatIds: number[] }} input
   * @param {(claim: () => Promise<object>) => Promise<any>} [inTransaction] opens the transaction the claim runs in. A route
   *   passes `(fn) => respondIdempotent(req, res, 201, fn)`, so the answer is stored with the hold.
   */
  return async function hold(ctx, seller, input, inTransaction = (fn) => withTransaction(ctx, fn)) {
    const left = { quote: 1, quota: 1, own: 3 };
    const again = (reason) => (left[reason] -= 1) >= 0;
    let quoted = await quote(ctx, seller, input);
    for (;;)
      try {
        const current = quoted;
        return await withDeadlockRetry(() => inTransaction(() => claim(ctx, seller, current)));
      } catch (err) {
        if (err instanceof QuoteChangedError && again('quote')) quoted = await quote(ctx, seller, input);
        // Tried again even when no hold was ended here: another buyer or the sweeper may just have done it.
        else if (err instanceof QuotaFullError && again('quota')) await expireShowHolds(ctx, input.showId);
        else if (err instanceof SeatsTakenError)
          throw new SeatsTakenError({ seats: await refusedSeats(ctx, seller, quoted) });
        else if (!lostToOwnHold(err)) throw err;
        else if (!again('own'))
          throw new ServiceBusyError(
            'Your other request for this show is still running.',
            { reason: 'HOLD_IN_PROGRESS' },
            2,
          );
      }
  };
}

module.exports = { createHold };
