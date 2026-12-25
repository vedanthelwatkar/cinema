'use strict';
// More time for a running hold (docs/booking-engine.md → Longer holds, D124): 10 minutes at a time, a limited
// number of times. The seats stay the same, and so do their price and tax.
const { withTransaction, withDeadlockRetry, currentTransaction } = require('@cbp/db');
const { ConflictError, CODES } = require('@cbp/common/errors');
const { rows, count } = require('./query');
const { ownerOf } = require('./seller');
const { loadSettings, holdLimits } = require('./settings');
const { MIN_HOLD_SECONDS, secondsLeft, lockBuyer } = require('./hoarding');
const rules = require('./showRules');
const holds = require('./holdView');

const EXTENSION_SECONDS = 600;
// A visitor of the website. A partner has a number of its own (Partner.MaxHoldExtensions).
const GUEST_EXTENSIONS = 1;

// Locked at once, so two requests for more time come one after the other. No row: the hold has ended.
const RUNNING_HOLD_SQL = `SELECT h.SeatCount, h.ExtensionCount, h.PaymentStartedAtUtc, sh.MovieId, p.MaxHoldExtensions,
       DATEDIFF(SECOND, SYSUTCDATETIME(), h.ExpiresAtUtc) AS RunsSeconds
  FROM dbo.SeatHold h WITH (UPDLOCK, ROWLOCK)
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  LEFT JOIN dbo.Partner p ON p.TenantId = h.TenantId AND p.Id = h.PartnerId
 WHERE h.TenantId = $tenantId AND h.Id = $holdId AND h.Status = 'ACTIVE' AND h.ExpiresAtUtc > SYSUTCDATETIME();`;

const EXTEND_HOLD_SQL = `UPDATE dbo.SeatHold SET ExpiresAtUtc = DATEADD(SECOND, $seconds, ExpiresAtUtc), ExtensionCount = ExtensionCount + 1
 WHERE TenantId = $tenantId AND Id = $holdId AND Status = 'ACTIVE';
SELECT @@ROWCOUNT AS n;`;

// From the hold's own seats to theirs by key, like every update of ShowSeat.
const EXTEND_SEATS_SQL = `UPDATE ss SET HoldExpiresAtUtc = DATEADD(SECOND, $seconds, ss.HoldExpiresAtUtc), UpdatedAtUtc = SYSUTCDATETIME()
  FROM dbo.SeatHoldSeat x
  JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
 WHERE x.TenantId = $tenantId AND x.HoldId = $holdId
   AND ss.TenantId = $tenantId AND ss.HoldId = $holdId AND ss.Status = 'HELD'
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

const refuse = (message, reason) => new ConflictError(CODES.CONFLICT, message, { reason });
const ended = () => new ConflictError(CODES.HOLD_EXPIRED, 'These seats are no longer held for you.');

/**
 * Ten more minutes for the seller's own hold, or 409. A guest never gets past the time a session may hold seats of
 * one show (hoarding.js). May run in the caller's transaction (an idempotent route); the caller then retries
 * deadlocks itself.
 */
async function extend(ctx, seller, holdPublicId) {
  const work = () =>
    withTransaction(ctx, async () => {
      const { Id: holdId, ShowId: showId } = await holds.findHold(ctx, seller, holdPublicId);
      const at = { tenantId: ctx.tenantId, holdId };
      const show = await rules.lockShow(ctx, showId);
      const owner = ownerOf(seller);
      await lockBuyer(ctx, owner, showId);
      const [hold] = await rows(RUNNING_HOLD_SQL, at);
      if (!hold) throw ended();
      // The time of a payment has its own rule (D115).
      if (hold.PaymentStartedAtUtc)
        throw refuse('A payment for these seats is still running.', 'PAYMENT_IN_PROGRESS');
      if (hold.ExtensionCount >= (hold.MaxHoldExtensions ?? GUEST_EXTENSIONS))
        throw refuse('These seats cannot be held any longer.', 'EXTENSION_LIMIT');
      rules.assertOnSale(show, seller.side, show.NowUtc);
      await rules.assertChannelSells(ctx, seller, { showId, movieId: hold.MovieId });

      const limits = holdLimits(await loadSettings(ctx), seller);
      const allowed = (await secondsLeft(ctx, owner, showId, limits)) - hold.RunsSeconds;
      const seconds = Math.min(EXTENSION_SECONDS, allowed);
      if (seconds < MIN_HOLD_SECONDS)
        throw refuse('You have held seats of this show for as long as allowed.', 'HELD_TOO_LONG');
      if ((await count(EXTEND_HOLD_SQL, { ...at, seconds })) !== 1) throw ended();
      // Fewer: the hold ran out this very moment and somebody took a seat. Everything rolls back.
      if ((await count(EXTEND_SEATS_SQL, { ...at, showId, seconds })) !== hold.SeatCount) throw ended();
      return holds.getHold(ctx, seller, holdPublicId);
    });
  return currentTransaction() ? work() : withDeadlockRetry(work);
}

module.exports = { extend };
