'use strict';
// Vouchers on a hold (docs/booking-engine.md → Vouchers, D142). The hold carries its code and the discount, so there is
// no use to give back: a hold that ends without a ticket doesn't count any more, and one that became a booking counts
// for good. The limits are counted under an application lock taken after the hold, so two people can't both take the
// last use. Prices and tax of the seats are never touched.
const { withTransaction, withDeadlockRetry, currentTransaction } = require('@cbp/db');
const { ConflictError, UnprocessableError, ServiceBusyError, CODES } = require('@cbp/common/errors');
const { applyBp, ROUNDING } = require('@cbp/common/money');
const { VOUCHER_DISCOUNT_TYPES } = require('@cbp/common/constants');
const { rows, count } = require('./query');
const { ownerOf } = require('./seller');
const { lockShow } = require('./showRules');
const holds = require('./holdView');

// The gateway takes no payment below one rupee: a voucher leaves nothing to pay, or at least this.
const MIN_PAYMENT_PAISE = 100;

// The hold is locked, so its payment can't start while its discount changes.
const LOCK_HOLD_SQL = `SELECT h.TotalPaise, h.PaymentStartedAtUtc,
       CASE WHEN h.Status = 'ACTIVE' AND h.ExpiresAtUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsRunning
  FROM dbo.SeatHold h WITH (UPDLOCK, ROWLOCK)
 WHERE h.TenantId = $tenantId AND h.Id = $holdId;`;

// EligiblePaise: what is paid for the seats of the voucher's categories; all of them when it names none.
const FIND_VOUCHER_SQL = `SELECT v.Id AS VoucherId, c.Id AS VoucherCodeId, v.DiscountType, v.ValuePaise, v.PercentBps, v.MaxDiscountPaise, v.MinOrderPaise, v.UsesPerCode,
       CASE WHEN v.IsActive = 1 AND v.ValidFromUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsKnown,
       CASE WHEN v.ValidToUtc <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS IsOver,
       CASE WHEN (NOT EXISTS (SELECT 1 FROM dbo.VoucherScope s WHERE s.TenantId = v.TenantId AND s.VoucherId = v.Id AND s.CinemaId IS NOT NULL)
                  OR EXISTS (SELECT 1 FROM dbo.VoucherScope s WHERE s.TenantId = v.TenantId AND s.VoucherId = v.Id AND s.CinemaId = sh.CinemaId))
             AND (NOT EXISTS (SELECT 1 FROM dbo.VoucherScope s WHERE s.TenantId = v.TenantId AND s.VoucherId = v.Id AND s.MovieId IS NOT NULL)
                  OR EXISTS (SELECT 1 FROM dbo.VoucherScope s WHERE s.TenantId = v.TenantId AND s.VoucherId = v.Id AND s.MovieId = sh.MovieId))
            THEN 1 ELSE 0 END AS FitsShow,
       (SELECT ISNULL(SUM(x.PayablePaise), 0) FROM dbo.SeatHoldSeat x
         WHERE x.TenantId = v.TenantId AND x.HoldId = $holdId
           AND (NOT EXISTS (SELECT 1 FROM dbo.VoucherScope s WHERE s.TenantId = v.TenantId AND s.VoucherId = v.Id AND s.SeatCategoryId IS NOT NULL)
                OR EXISTS (SELECT 1 FROM dbo.VoucherScope s WHERE s.TenantId = v.TenantId AND s.VoucherId = v.Id AND s.SeatCategoryId = x.SeatCategoryId))) AS EligiblePaise
  FROM dbo.VoucherCode c
  JOIN dbo.Voucher v ON v.TenantId = c.TenantId AND v.Id = c.VoucherId
  JOIN dbo.Show sh ON sh.TenantId = c.TenantId AND sh.Id = $showId
 WHERE c.TenantId = $tenantId AND c.Code = CAST($code AS VARCHAR(30));`;

// The last lock of its transaction before seats and payments; whoever waits keeps a connection, so not for long.
const LOCK_SQL = `DECLARE @r INT, @name NVARCHAR(255) = $resource;
EXEC @r = sp_getapplock @Resource = @name, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 2000;
SELECT @r AS n;`;

// A hold that ran out counts until it is ended: it can still become a booking.
const USES_OF_CODE_SQL = `SELECT COUNT(*) AS n FROM dbo.SeatHold
 WHERE TenantId = $tenantId AND VoucherCodeId = $voucherCodeId AND Id <> $holdId AND Status IN ('ACTIVE', 'CONVERTED');`;

const CUSTOMER_LIMIT_SQL =
  'SELECT PerCustomerLimit FROM dbo.Voucher WHERE TenantId = $tenantId AND Id = $voucherId;';
const USES_OF_CUSTOMER_SQL = `SELECT COUNT(*) AS n FROM dbo.SeatHold
 WHERE TenantId = $tenantId AND VoucherId = $voucherId AND CustomerMobile = $mobile AND Id <> $holdId AND Status IN ('ACTIVE', 'CONVERTED');`;

// Each write carries the conditions once more; no row rolls everything back.
const SET_VOUCHER_SQL = `UPDATE dbo.SeatHold SET VoucherId = $voucherId, VoucherCodeId = $voucherCodeId, DiscountPaise = $discountPaise
 WHERE TenantId = $tenantId AND Id = $holdId AND Status = 'ACTIVE' AND ExpiresAtUtc > SYSUTCDATETIME() AND PaymentStartedAtUtc IS NULL;
SELECT @@ROWCOUNT AS n;`;
const CLEAR_VOUCHER_SQL = `UPDATE dbo.SeatHold SET VoucherId = NULL, VoucherCodeId = NULL, DiscountPaise = 0
 WHERE TenantId = $tenantId AND Id = $holdId AND Status = 'ACTIVE' AND ExpiresAtUtc > SYSUTCDATETIME() AND PaymentStartedAtUtc IS NULL;
SELECT @@ROWCOUNT AS n;`;

const MESSAGES = Object.freeze({
  // Also for one that is switched off or hasn't started: nobody learns which codes exist.
  NOT_FOUND: 'This voucher code is not valid.',
  EXPIRED: 'This voucher has expired.',
  NOT_FOR_BOOKING: 'This voucher is not valid for these seats.',
  MIN_ORDER: 'The total is too low for this voucher.',
  USED_UP: 'This voucher has been used already.',
  CUSTOMER_LIMIT: 'This voucher has been used already with this mobile number.',
});
/** @param {keyof typeof MESSAGES} reason */
const refuse = (reason, more) =>
  new UnprocessableError(CODES.VOUCHER_INVALID, MESSAGES[reason], { reason, ...more });
const ended = () => new ConflictError(CODES.HOLD_EXPIRED, 'These seats are no longer held for you.');

const paiseOrNull = (value) => (value === null || value === undefined ? null : Number(value));

/**
 * What a voucher takes off, in paise: never more than the seats it is for, and it leaves nothing to pay or an amount the
 * gateway takes. 0 = nothing to take off.
 * @param {{ DiscountType: string, ValuePaise?: any, PercentBps?: number, MaxDiscountPaise?: any }} rule
 */
function discountOf(rule, { eligiblePaise, totalPaise }) {
  const wanted =
    rule.DiscountType === VOUCHER_DISCOUNT_TYPES.PERCENT
      ? Math.min(
          applyBp(eligiblePaise, rule.PercentBps, ROUNDING.DOWN),
          paiseOrNull(rule.MaxDiscountPaise) ?? Infinity,
        )
      : Number(rule.ValuePaise);
  const discount = Math.min(wanted, eligiblePaise);
  const left = totalPaise - discount;
  return left === 0 || left >= MIN_PAYMENT_PAISE ? discount : Math.max(0, totalPaise - MIN_PAYMENT_PAISE);
}

async function lockUses(resource) {
  if ((await count(LOCK_SQL, { resource })) < 0)
    throw new ServiceBusyError(
      'This voucher is being used by many people right now. Please try again.',
      { reason: 'VOUCHER_IN_USE' },
      2,
    );
}

/** The seller's own hold, locked, while its price may still change; else 409. */
async function lockOpenHold(ctx, seller, holdPublicId) {
  const { Id: holdId, ShowId: showId } = await holds.findHold(ctx, seller, holdPublicId);
  await lockShow(ctx, showId);
  const at = { tenantId: ctx.tenantId, holdId };
  const [hold] = await rows(LOCK_HOLD_SQL, at);
  if (!hold.IsRunning) throw ended();
  // The gateway has been asked for an amount already.
  if (hold.PaymentStartedAtUtc)
    throw new ConflictError(CODES.CONFLICT, 'A payment for these seats is still running.', {
      reason: 'PAYMENT_IN_PROGRESS',
    });
  return { at, showId, totalPaise: Number(hold.TotalPaise) };
}

const inOwnTransaction = (ctx, fn) => {
  const work = () => withTransaction(ctx, fn);
  return currentTransaction() ? work() : withDeadlockRetry(work);
};

/**
 * Puts a voucher on the seller's own hold, in place of the one it may have. Refused: 422 VOUCHER_INVALID with
 * `details.reason`. May run in the caller's transaction (an idempotent route), which then retries deadlocks itself.
 * @param {string} code as the customer typed it, in capitals
 */
const applyVoucher = (ctx, seller, holdPublicId, code) =>
  inOwnTransaction(ctx, async () => {
    const { at, showId, totalPaise } = await lockOpenHold(ctx, seller, holdPublicId);
    const [voucher] = await rows(FIND_VOUCHER_SQL, { ...at, showId, code });
    if (!voucher?.IsKnown) throw refuse('NOT_FOUND');
    if (voucher.IsOver) throw refuse('EXPIRED');
    // Only on our own website and app: a partner's customers can't use one, whatever the partner sends.
    const eligiblePaise = Number(voucher.EligiblePaise);
    if (ownerOf(seller).partnerId !== null || !voucher.FitsShow || eligiblePaise === 0)
      throw refuse('NOT_FOR_BOOKING');
    const minOrderPaise = paiseOrNull(voucher.MinOrderPaise);
    if (minOrderPaise !== null && totalPaise < minOrderPaise) throw refuse('MIN_ORDER', { minOrderPaise });
    const discountPaise = discountOf(voucher, { eligiblePaise, totalPaise });
    if (discountPaise === 0) throw refuse('NOT_FOR_BOOKING');

    const { VoucherId: voucherId, VoucherCodeId: voucherCodeId } = voucher;
    if (voucher.UsesPerCode !== null) {
      await lockUses(`voucher:${ctx.tenantId}:code:${voucherCodeId}`);
      // A new statement, so it sees what the one before us stored.
      if ((await count(USES_OF_CODE_SQL, { ...at, voucherCodeId })) >= voucher.UsesPerCode)
        throw refuse('USED_UP');
    }
    if ((await count(SET_VOUCHER_SQL, { ...at, voucherId, voucherCodeId, discountPaise })) !== 1)
      throw ended();
    return holds.getHold(ctx, seller, holdPublicId);
  });

/** Takes the voucher off again; a hold without one is answered as it is. */
const removeVoucher = (ctx, seller, holdPublicId) =>
  inOwnTransaction(ctx, async () => {
    const { at } = await lockOpenHold(ctx, seller, holdPublicId);
    if ((await count(CLEAR_VOUCHER_SQL, at)) !== 1) throw ended();
    return holds.getHold(ctx, seller, holdPublicId);
  });

/**
 * 422 when this mobile number has used the hold's voucher as often as one customer may. In the transaction that then
 * stores the number on the hold, with the hold locked.
 */
async function assertCustomerMayUse(at, voucherId, mobile) {
  const [{ PerCustomerLimit: limit }] = await rows(CUSTOMER_LIMIT_SQL, { tenantId: at.tenantId, voucherId });
  if (limit === null) return;
  await lockUses(`voucher:${at.tenantId}:${voucherId}:customer:${mobile}`);
  if ((await count(USES_OF_CUSTOMER_SQL, { ...at, voucherId, mobile })) >= limit)
    throw refuse('CUSTOMER_LIMIT');
}

module.exports = { applyVoucher, removeVoucher, assertCustomerMayUse, discountOf };
