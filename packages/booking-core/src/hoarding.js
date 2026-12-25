'use strict';
// How many seats a visitor of the website may hold at once, and for how long (docs/booking-engine.md → Hold,
// Hoarding). A session costs nothing, so the seats are counted by session and by address. The quote asks for a quick
// answer; the claim asks again under locks, because holds sent together would all read "none held yet" (D123).
const { ConflictError, ServiceBusyError, CODES } = require('@cbp/common/errors');
const { rows, count } = require('./query');

const MAX_HELD_PER_SESSION = 20;
// A session may hold seats of one show for this many times the normal hold, in any hour. With long holds the time
// looked at grows too, or the first hold would be forgotten while the second still runs.
const MAX_HOLD_TIMES = 2;
const lookBackSeconds = (ttlSeconds) => Math.max(3600, 2 * MAX_HOLD_TIMES * ttlSeconds);
const MIN_HOLD_SECONDS = 60;

// Seats held at this moment besides the hold being replaced: by this session on other shows, and by the other
// sessions of the same address on this show. HeldSeconds: how long this session has held seats of this show since
// $sinceSeconds (negative); the time of a payment doesn't count, that has its own limit (D115).
const HELD_SQL = `SELECT
  (SELECT ISNULL(SUM(h.SeatCount), 0) FROM dbo.SeatHold h
    WHERE h.TenantId = $tenantId AND h.GuestSessionId = $guestSessionId AND h.Status = 'ACTIVE'
      AND h.ExpiresAtUtc > SYSUTCDATETIME() AND h.ShowId <> $showId) AS BySession,
  (SELECT ISNULL(SUM(h.SeatCount), 0) FROM dbo.SeatHold h
     JOIN dbo.GuestSession g ON g.TenantId = h.TenantId AND g.Id = h.GuestSessionId
     JOIN dbo.GuestSession me ON me.TenantId = g.TenantId AND me.IpHash = g.IpHash AND me.Id = $guestSessionId
    WHERE h.TenantId = $tenantId AND h.ShowId = $showId AND h.Status = 'ACTIVE'
      AND h.ExpiresAtUtc > SYSUTCDATETIME() AND h.GuestSessionId <> $guestSessionId) AS ByAddress,
  (SELECT ISNULL(SUM(DATEDIFF(SECOND, h.CreatedAtUtc, e.EndUtc)), 0) FROM dbo.SeatHold h
    CROSS APPLY (SELECT MIN(x.AtUtc) AS EndUtc FROM (VALUES (h.ExpiresAtUtc), (ISNULL(h.EndedAtUtc, h.ExpiresAtUtc)),
           (ISNULL(h.PaymentStartedAtUtc, h.ExpiresAtUtc)), (SYSUTCDATETIME())) x (AtUtc)) e
    WHERE h.TenantId = $tenantId AND h.GuestSessionId = $guestSessionId AND h.ShowId = $showId
      AND h.CreatedAtUtc > DATEADD(SECOND, $sinceSeconds, SYSUTCDATETIME())) AS HeldSeconds;`;

// Kept to the commit, always in this order, after the show and before any hold. Only buyers of one session, or
// of one address in one show, wait for each other: 2 seconds for both locks together, because whoever waits keeps a
// connection and the show's shared lock.
const LOCK_BUYER_SQL = `DECLARE @r INT, @left INT, @from DATETIME2 = SYSUTCDATETIME(), @address VARCHAR(255), @session VARCHAR(255) = CONCAT('hold:', $tenantId, ':session:', $guestSessionId);
SELECT @address = CONCAT('hold:', $tenantId, ':show:', $showId, ':', g.IpHash)
  FROM dbo.GuestSession g WHERE g.TenantId = $tenantId AND g.Id = $guestSessionId;
EXEC @r = sp_getapplock @Resource = @session, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 2000;
IF @r >= 0
BEGIN
  SET @left = 2000 - DATEDIFF(MILLISECOND, @from, SYSUTCDATETIME());
  IF @left < 0 SET @left = 0;
  EXEC @r = sp_getapplock @Resource = @address, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @left;
END
SELECT @r AS n;`;

/** What the company allows. One booking of the largest size must always fit a session and an address (D122, D128). */
const limitsOf = (settings, ttlSeconds) => ({
  perSession: Math.max(MAX_HELD_PER_SESSION, settings.MAX_SEATS_PER_BOOKING),
  perAddress: Math.max(settings.MAX_HELD_SEATS_PER_ADDRESS, settings.MAX_SEATS_PER_BOOKING),
  ttlSeconds,
});

const heldBy = async (ctx, guestSessionId, showId, limits) =>
  (
    await rows(HELD_SQL, {
      tenantId: ctx.tenantId,
      guestSessionId,
      showId,
      sinceSeconds: -lookBackSeconds(limits.ttlSeconds),
    })
  )[0];
const timeLeft = (limits, held) => MAX_HOLD_TIMES * limits.ttlSeconds - held.HeldSeconds;

/** How many seconds from now this owner may still hold seats of the show; no limit for a partner. */
async function secondsLeft(ctx, { guestSessionId }, showId, limits) {
  return guestSessionId === null
    ? Infinity
    : timeLeft(limits, await heldBy(ctx, guestSessionId, showId, limits));
}

/**
 * 409 when the guest would hold too many seats, or has held seats of this show for too long. A partner and the box
 * office serve many buyers and have no such limit.
 * @returns how many seconds the new hold may last
 */
async function assertMayHold(ctx, { guestSessionId }, showId, asked, limits) {
  if (guestSessionId === null) return limits.ttlSeconds;
  const held = await heldBy(ctx, guestSessionId, showId, limits);
  if (held.BySession + asked > limits.perSession || held.ByAddress + asked > limits.perAddress)
    throw new ConflictError(CODES.CONFLICT, 'Too many seats are being held. Finish or release them first.', {
      reason: 'TOO_MANY_HELD',
    });
  const left = timeLeft(limits, held);
  if (left < MIN_HOLD_SECONDS)
    throw new ConflictError(
      CODES.CONFLICT,
      'You have held seats of this show for as long as allowed. Pay for them, or try again later.',
      { reason: 'HELD_TOO_LONG' },
    );
  return Math.min(limits.ttlSeconds, left);
}

/** Until the transaction ends nobody else of this session or address can hold seats, or hold them longer. */
async function lockBuyer(ctx, { guestSessionId }, showId) {
  if (guestSessionId === null) return;
  const got = await count(LOCK_BUYER_SQL, { tenantId: ctx.tenantId, guestSessionId, showId });
  // Not a 409: that would be stored for the Idempotency-Key and answer every retry for a day.
  if (got < 0)
    throw new ServiceBusyError(
      'Many seats of this show are being chosen right now. Please try again.',
      { reason: 'HOLD_IN_PROGRESS' },
      2,
    );
}

/** The same in the claim, where it counts. */
async function lockAndAssertMayHold(ctx, owner, showId, asked, limits) {
  await lockBuyer(ctx, owner, showId);
  // A new statement, so it sees what the one before us stored.
  return assertMayHold(ctx, owner, showId, asked, limits);
}

module.exports = { MIN_HOLD_SECONDS, limitsOf, secondsLeft, assertMayHold, lockBuyer, lockAndAssertMayHold };
