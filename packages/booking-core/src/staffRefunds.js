'use strict';
// What staff may do with a refund the gateway refused (docs/payments.md → Refunds): send it once more, or say that the
// money went back another way. Only from FAILED: a PENDING or SENT refund may be on its way, and the customer would be
// paid twice. Both run in the caller's transaction, which also writes the audit entry.
const { NotFoundError, ConflictError, CODES } = require('@cbp/common/errors');
const { REFUND_STATUS } = require('@cbp/common/constants');
const { rows, count } = require('./query');

// Staff of some cinemas: only refunds of shows there (refund → payment → hold → show).
const FIND_SQL = `SELECT r.Id, r.PublicId, a.Environment
  FROM dbo.Refund r
  JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
  JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  LEFT JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId
 WHERE r.TenantId = $tenantId AND r.PublicId = TRY_CAST($refundPublicId AS UNIQUEIDENTIFIER)
   AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId));`;

// The next attempt has a new reference (PublicId and Attempt). The gateway has said that the one before failed.
const RETRY_SQL = `UPDATE dbo.Refund SET Status = 'PENDING', Attempt = Attempt + 1, GatewayRefundId = NULL, FailedTries = 0, LastError = NULL,
       NextAttemptAtUtc = SYSUTCDATETIME(), UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $refundId AND Status = 'FAILED' AND Attempt = $attempt;
SELECT @@ROWCOUNT AS n;`;

const SETTLE_OUTSIDE_SQL = `UPDATE dbo.Refund SET Status = 'SETTLED_OUTSIDE', SettledOutsideRef = $reference, SettledOutsideBy = $userId,
       CompletedAtUtc = SYSUTCDATETIME(), UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $refundId AND Status = 'FAILED' AND Attempt = $attempt;
SELECT @@ROWCOUNT AS n;`;

/** cinemaIds null = every cinema; an empty list = none. */
async function find(ctx, refundPublicId) {
  const cinemaIds = ctx.cinemaIds === null ? null : JSON.stringify(ctx.cinemaIds ?? []);
  const [refund] = await rows(FIND_SQL, { tenantId: ctx.tenantId, refundPublicId, cinemaIds });
  if (!refund) throw new NotFoundError('Refund not found.');
  return refund;
}

function assertChanged(n) {
  if (n !== 1)
    throw new ConflictError(
      CODES.CONFLICT,
      'This refund is no longer waiting for a decision. Reload the list.',
      { reason: 'REFUND_CHANGED' },
    );
}

/**
 * Puts a failed refund back to PENDING; the job sends it.
 * @param {object} ctx staff: tenantId and cinemaIds (null = all)
 * @param {string} refundPublicId
 * @param {{ attempt: number, environment: string }} seen attempt: the failed one the caller saw; environment: this
 *   installation's, because its job sends no refund of an account of the other one
 */
async function retryRefund(ctx, refundPublicId, { attempt, environment }) {
  const refund = await find(ctx, refundPublicId);
  if (refund.Environment !== environment)
    throw new ConflictError(
      CODES.CONFLICT,
      'This installation does not send refunds of this payment account.',
      { reason: 'OTHER_ENVIRONMENT' },
    );
  assertChanged(await count(RETRY_SQL, { tenantId: ctx.tenantId, refundId: refund.Id, attempt }));
  return { id: refund.PublicId, status: REFUND_STATUS.PENDING, attempt: attempt + 1 };
}

/**
 * The money of a failed refund went back another way. Final.
 * @param {object} ctx staff: tenantId, userId and cinemaIds (null = all)
 * @param {string} refundPublicId
 * @param {{ attempt: number, reference: string }} said
 */
async function settleRefundOutside(ctx, refundPublicId, { attempt, reference }) {
  const refund = await find(ctx, refundPublicId);
  assertChanged(
    await count(SETTLE_OUTSIDE_SQL, {
      tenantId: ctx.tenantId,
      refundId: refund.Id,
      attempt,
      reference,
      userId: ctx.userId,
    }),
  );
  return { id: refund.PublicId, status: REFUND_STATUS.SETTLED_OUTSIDE, attempt };
}

module.exports = { retryRefund, settleRefundOutside };
