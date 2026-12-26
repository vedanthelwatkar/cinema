'use strict';
// The only way a payment becomes CAPTURED (docs/payments.md → One capture, one outcome): what the gateway says about an
// order ends as a booking or as a refund that is due. The check after the checkout, the webhook and the job all call it,
// also at the same moment; every step is safe to repeat, and a stop between two steps loses nothing.
const { withDetachedTransaction, withDeadlockRetry, currentTransaction } = require('@cbp/db');
const { logger } = require('@cbp/common/logger');
const { PAYMENT_STATUS, PAYMENT_OUTCOMES, REFUND_REASONS } = require('@cbp/common/constants');
const { rows, count } = require('./query');
const { lockShow } = require('./showRules');
const { endHold } = require('./release');
const { confirm, NoBookingError } = require('./confirm');

// From here on a payment that can't be settled is an error in the log at every try.
const LOUD_AFTER_TRIES = 5;

// Amounts are compared in SQL: BIGINT arrives as text.
const READ_SQL = `SELECT p.Id, p.HoldId, h.ShowId, p.Status, p.Outcome, p.OutcomeReason, p.BookingId, p.GatewayPaymentId, p.CaptureSeenAtUtc, p.DuplicateOfId,
       CASE WHEN p.CapturedPaise = p.AmountPaise AND p.CapturedCurrency = p.Currency THEN 1 ELSE 0 END AS IsExact
  FROM dbo.Payment p
  JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
 WHERE p.TenantId = $tenantId AND p.Id = $paymentId;`;

// Which capture is the payment's own is the same choice in every process: the right amount with nothing given back
// first, then the oldest.
const NOTE_CAPTURE_SQL = `UPDATE p SET CaptureSeenAtUtc = SYSUTCDATETIME(), GatewayPaymentId = c.gatewayPaymentId, CapturedPaise = c.amountPaise,
       CapturedCurrency = c.currency, GatewayOrderId = ISNULL(p.GatewayOrderId, $gatewayOrderId),
       NextCheckAtUtc = CASE WHEN p.NextCheckAtUtc < DATEADD(SECOND, 60, SYSUTCDATETIME()) THEN p.NextCheckAtUtc ELSE DATEADD(SECOND, 60, SYSUTCDATETIME()) END, UpdatedAtUtc = SYSUTCDATETIME()
  FROM dbo.Payment p
 CROSS APPLY (SELECT TOP 1 x.gatewayPaymentId, x.amountPaise, x.currency
    FROM OPENJSON($captures) WITH (gatewayPaymentId VARCHAR(100), amountPaise BIGINT, currency VARCHAR(10), refundedPaise BIGINT,
         refundPendingPaise BIGINT, capturedAtUtc DATETIME2(3)) x
   ORDER BY CASE WHEN x.amountPaise = p.AmountPaise AND x.currency = p.Currency AND x.refundedPaise + x.refundPendingPaise = 0 THEN 0 ELSE 1 END,
         ISNULL(x.capturedAtUtc, '9999-12-31'), x.gatewayPaymentId COLLATE Latin1_General_100_BIN2) c
 WHERE p.TenantId = $tenantId AND p.Id = $paymentId AND p.CaptureSeenAtUtc IS NULL;
SELECT @@ROWCOUNT AS n;`;

const ORDER_FOUND_SQL = `UPDATE dbo.Payment SET Status = 'PENDING', GatewayOrderId = ISNULL(GatewayOrderId, $gatewayOrderId), UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $paymentId AND Status = 'CREATED';
SELECT @@ROWCOUNT AS n;`;

// An order the gateway doesn't know may still be on its way there, so it counts as closed only after 15 minutes. When we
// give up making one, a payment that got its order meanwhile stays: somebody may be paying for it.
const CLOSE_SQL = `UPDATE dbo.Payment
   SET Status = CASE WHEN $notFound = 1 OR OrderExpiresAtUtc <= SYSUTCDATETIME() THEN 'EXPIRED' ELSE 'FAILED' END, UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $paymentId AND CaptureSeenAtUtc IS NULL
   AND ((Status = 'PENDING' AND $notFound = 0 AND $neverMade = 0)
     OR (Status = 'CREATED' AND ($notFound = 0 OR CreatedAtUtc < DATEADD(MINUTE, -15, SYSUTCDATETIME()))));
SELECT @@ROWCOUNT AS n;`;

// Asked again when the order ends and after 72 hours: a second capture can come late, and its webhook can get lost.
// The failed tries start again at 0, or a payment that is settled would stay in the staff's list (D141).
const BOOKED_SQL = `UPDATE dbo.Payment SET Status = 'CAPTURED', Outcome = 'BOOKED', BookingId = $bookingId, Method = LEFT($method, 30), FailedTries = 0, LastError = NULL, UpdatedAtUtc = SYSUTCDATETIME(),
       NextCheckAtUtc = CASE WHEN OrderExpiresAtUtc > SYSUTCDATETIME() THEN DATEADD(SECOND, 10, OrderExpiresAtUtc)
         WHEN DATEADD(HOUR, 72, CreatedAtUtc) > SYSUTCDATETIME() THEN DATEADD(HOUR, 72, CreatedAtUtc) END
 WHERE TenantId = $tenantId AND Id = $paymentId AND Status <> 'CAPTURED';
SELECT @@ROWCOUNT AS n;`;
const REFUND_DUE_SQL = `UPDATE dbo.Payment SET Status = 'CAPTURED', Outcome = 'REFUND_DUE', OutcomeReason = $reason, Method = LEFT($method, 30), FailedTries = 0, LastError = NULL, UpdatedAtUtc = SYSUTCDATETIME(),
       NextCheckAtUtc = CASE WHEN OrderExpiresAtUtc > SYSUTCDATETIME() THEN DATEADD(SECOND, 10, OrderExpiresAtUtc)
         WHEN DATEADD(HOUR, 72, CreatedAtUtc) > SYSUTCDATETIME() THEN DATEADD(HOUR, 72, CreatedAtUtc) END
 WHERE TenantId = $tenantId AND Id = $paymentId AND Status <> 'CAPTURED';
SELECT @@ROWCOUNT AS n;`;

// What is left to give back; all of it back already: nothing is sent, and the row says how much it was.
const INSERT_REFUNDS_SQL = `INSERT INTO dbo.Refund (TenantId, PaymentId, AmountPaise, Status, NextAttemptAtUtc, CompletedAtUtc)
SELECT p.TenantId, p.Id, CASE WHEN x.refundedPaise < p.CapturedPaise THEN p.CapturedPaise - x.refundedPaise ELSE p.CapturedPaise END,
       CASE WHEN x.refundedPaise < p.CapturedPaise THEN 'PENDING' ELSE 'SETTLED_OUTSIDE' END,
       CASE WHEN x.refundedPaise < p.CapturedPaise THEN SYSUTCDATETIME() END,
       CASE WHEN x.refundedPaise < p.CapturedPaise THEN NULL ELSE SYSUTCDATETIME() END
  FROM dbo.Payment p
  JOIN OPENJSON($captures) WITH (gatewayPaymentId VARCHAR(100), refundedPaise BIGINT) x
    ON x.gatewayPaymentId COLLATE Latin1_General_100_BIN2 = p.GatewayPaymentId
 WHERE p.TenantId = $tenantId AND p.HoldId = $holdId AND (p.Id = $paymentId OR p.DuplicateOfId = $paymentId) AND p.Outcome = 'REFUND_DUE'
   AND NOT EXISTS (SELECT 1 FROM dbo.Refund r WHERE r.TenantId = p.TenantId AND r.PaymentId = p.Id);
SELECT @@ROWCOUNT AS n;`;

// The hold before its payments, as in the confirm.
const LOCK_HOLD_SQL =
  'SELECT Id FROM dbo.SeatHold WITH (UPDLOCK, ROWLOCK) WHERE TenantId = $tenantId AND Id = $holdId;';
const INSERT_DUPLICATES_SQL = `INSERT INTO dbo.Payment (TenantId, HoldId, Provider, PaymentGatewayConfigId, GatewayOrderId, GatewayPaymentId, DuplicateOfId, Status, Outcome,
       OutcomeReason, Currency, AmountPaise, DiscountPaise, CapturedPaise, CapturedCurrency, CaptureSeenAtUtc, Method, OrderExpiresAtUtc)
SELECT p.TenantId, p.HoldId, p.Provider, p.PaymentGatewayConfigId, p.GatewayOrderId, x.gatewayPaymentId, p.Id, 'CAPTURED', 'REFUND_DUE',
       'DUPLICATE_CAPTURE', p.Currency, p.AmountPaise, p.DiscountPaise, x.amountPaise, x.currency, SYSUTCDATETIME(), LEFT(x.method, 30), p.OrderExpiresAtUtc
  FROM dbo.Payment p
 CROSS JOIN OPENJSON($captures) WITH (gatewayPaymentId VARCHAR(100), amountPaise BIGINT, currency VARCHAR(10), method NVARCHAR(200)) x
 WHERE p.TenantId = $tenantId AND p.Id = $paymentId AND p.GatewayPaymentId <> x.gatewayPaymentId COLLATE Latin1_General_100_BIN2
   AND NOT EXISTS (SELECT 1 FROM dbo.Payment d WHERE d.TenantId = p.TenantId AND d.Provider = p.Provider
         AND d.GatewayPaymentId = x.gatewayPaymentId COLLATE Latin1_General_100_BIN2);
SELECT @@ROWCOUNT AS n;`;

// A payment that somebody else has settled meanwhile did not fail; one whose second capture can't be stored did.
const FAILED_TRY_SQL = `UPDATE dbo.Payment SET FailedTries = FailedTries + 1, LastError = LEFT($error, 300), UpdatedAtUtc = SYSUTCDATETIME(),
       NextCheckAtUtc = CASE WHEN NextCheckAtUtc < DATEADD(SECOND, 60, SYSUTCDATETIME()) THEN NextCheckAtUtc ELSE DATEADD(SECOND, 60, SYSUTCDATETIME()) END
OUTPUT INSERTED.FailedTries AS n
 WHERE TenantId = $tenantId AND Id = $paymentId AND (Status <> 'CAPTURED' OR $evenSettled = 1);`;

/** Somebody else settled it, or noted money, while we were at it: our transaction has to roll back. */
class OvertakenError extends Error {}

// On its own, whatever happens to the request that asked for it: the customer may have closed the page.
const inTransaction = (ctx, fn) => withDeadlockRetry(() => withDetachedTransaction(ctx, fn));

/** Runs `fn`; an overtaken one has done nothing, which is fine. */
const unlessOvertaken = (promise) =>
  promise.catch((err) => {
    if (!(err instanceof OvertakenError)) throw err;
  });

async function read(ctx, at) {
  const [payment] = await inTransaction(ctx, () => rows(READ_SQL, at));
  if (!payment || payment.DuplicateOfId) throw new Error('settle needs the first payment of an order');
  return payment;
}

/** The order has brought no money: still open, or over for good, which gives the seats back at once. */
async function settleWithoutCapture(ctx, at, { status, gatewayOrderId = null, neverMade = false }) {
  if (status === 'PENDING') {
    if (gatewayOrderId) await inTransaction(ctx, () => count(ORDER_FOUND_SQL, { ...at, gatewayOrderId }));
    return;
  }
  const payment = await read(ctx, at);
  if (status === 'NOT_FOUND' && payment.Status === PAYMENT_STATUS.PENDING)
    logger.error('the gateway does not know an order it gave us', { paymentId: payment.Id });
  const live = payment.Status === PAYMENT_STATUS.CREATED || payment.Status === PAYMENT_STATUS.PENDING;
  if (!live || payment.CaptureSeenAtUtc) return;
  await unlessOvertaken(
    inTransaction(ctx, async () => {
      await lockShow(ctx, payment.ShowId);
      await endHold({ tenantId: at.tenantId, showId: payment.ShowId, holdId: payment.HoldId });
      const notFound = status === 'NOT_FOUND' ? 1 : 0;
      if ((await count(CLOSE_SQL, { ...at, notFound, neverMade: neverMade ? 1 : 0 })) !== 1)
        throw new OvertakenError();
    }),
  );
}

/** The booking and the payment in one transaction. @returns why there is no booking, or null */
async function book(ctx, at, payment, capture) {
  try {
    const { created } = await inTransaction(ctx, () =>
      confirm(ctx, payment.HoldId, async ({ bookingId }) => {
        const booked = { ...at, bookingId, method: capture.method ?? null };
        if ((await count(BOOKED_SQL, booked)) !== 1) throw new OvertakenError();
      }),
    );
    // By another payment; or by this one in another process, which the next step finds out.
    return created ? null : REFUND_REASONS.ALREADY_BOOKED;
  } catch (err) {
    if (err instanceof OvertakenError) return null;
    if (err instanceof NoBookingError) return err.outcome;
    throw err;
  }
}

/** The payment's own capture: a ticket, or its money back. */
async function decide(ctx, at, payment, capture) {
  let reason;
  if (capture.refundedPaise + capture.refundPendingPaise > 0) reason = REFUND_REASONS.REFUNDED_OUTSIDE;
  else if (!payment.IsExact) {
    reason = REFUND_REASONS.AMOUNT_MISMATCH;
    logger.error('a payment of another amount than asked: no ticket', {
      paymentId: payment.Id,
      offerIds: capture.offerIds,
    });
  } else reason = await book(ctx, at, payment, capture);
  if (!reason) return;

  await unlessOvertaken(
    inTransaction(ctx, async () => {
      await lockShow(ctx, payment.ShowId);
      // The order is paid, so nobody can pay for this hold again. Not when it became a booking: that isn't touched.
      await endHold({ tenantId: at.tenantId, showId: payment.ShowId, holdId: payment.HoldId });
      const due = { ...at, reason, method: capture.method ?? null };
      if ((await count(REFUND_DUE_SQL, due)) !== 1) throw new OvertakenError();
      await insertRefunds(at, payment, [capture], 1);
    }),
  );
}

async function insertRefunds({ tenantId, paymentId }, { HoldId: holdId }, captures, expected) {
  const made = await count(INSERT_REFUNDS_SQL, {
    tenantId,
    paymentId,
    holdId,
    captures: JSON.stringify(captures),
  });
  if (made !== expected) throw new Error('a refund that is due was not stored');
}

/** Every other capture of the order is money paid twice: a payment row of its own, and its refund. */
async function refundDuplicates(ctx, at, payment, others) {
  if (!others.length) return;
  const made = await inTransaction(ctx, async () => {
    // One at a time; the next statement then sees what the one before has stored.
    await rows(LOCK_HOLD_SQL, { tenantId: at.tenantId, holdId: payment.HoldId });
    const n = await count(INSERT_DUPLICATES_SQL, { ...at, captures: JSON.stringify(others) });
    if (n) await insertRefunds(at, payment, others, n);
    return n;
  });
  if (made) logger.warn('an order was paid more than once: refund due', { paymentId: payment.Id, made });
}

/** Counts a failed try. @returns false when the payment has been settled meanwhile, so that nothing failed */
async function noteFailure(ctx, at, err, evenSettled) {
  try {
    const bind = { ...at, error: String(err?.message ?? err), evenSettled: evenSettled ? 1 : 0 };
    const [failed] = await inTransaction(ctx, () => rows(FAILED_TRY_SQL, bind));
    if (!failed) return false;
    const level = failed.n >= LOUD_AFTER_TRIES ? 'error' : 'warn';
    logger[level]('a paid order could not be settled; it is tried again', {
      paymentId: at.paymentId,
      tries: failed.n,
      err,
    });
  } catch (second) {
    // The first error is the one to hear about.
    logger.error('a failed try could not be counted', { paymentId: at.paymentId, err, second });
  }
  return true;
}

const failureOf = (promise) =>
  promise.then(
    () => null,
    (err) => err,
  );

async function settleCaptures(ctx, at, { gatewayOrderId = null }, captures) {
  // First of all, alone: whatever goes wrong after this, we know that there is money.
  const noted = { ...at, gatewayOrderId, captures: JSON.stringify(captures) };
  const unknown = await failureOf(inTransaction(ctx, () => count(NOTE_CAPTURE_SQL, noted)));
  if (unknown) {
    await noteFailure(ctx, at, unknown, true);
    throw unknown;
  }
  // Read back, because another process may have noted another capture first.
  const payment = await read(ctx, at);
  const own = captures.find((c) => c.gatewayPaymentId === payment.GatewayPaymentId);
  const others = captures.filter((c) => c !== own);
  // The others first: until they are stored nothing but the unsettled payment keeps the job looking at this order.
  const lost = await failureOf(refundDuplicates(ctx, at, payment, others));
  const undecided =
    own && payment.Status !== PAYMENT_STATUS.CAPTURED ? await failureOf(decide(ctx, at, payment, own)) : null;
  const failure = lost ?? undecided;
  if (failure && (await noteFailure(ctx, at, failure, Boolean(lost)))) throw failure;
}

const isAmount = (n) => Number.isSafeInteger(n) && n >= 0;

/** Each capture once. Anything that isn't what an adapter promises is refused before it can decide about money. */
function checked({ status, captures }) {
  if (!['NOT_FOUND', 'PENDING', 'CLOSED'].includes(status))
    throw new Error('settle needs a known order status');
  for (const c of captures)
    if (
      !/^\S{1,100}$/.test(c.gatewayPaymentId) ||
      !/^[A-Z]{3}$/.test(c.currency) ||
      !(isAmount(c.amountPaise) && c.amountPaise > 0) ||
      !isAmount(c.refundedPaise) ||
      !isAmount(c.refundPendingPaise)
    )
      throw new Error('settle needs whole captures');
  return [...new Map(captures.map((c) => [c.gatewayPaymentId, c])).values()];
}

/** Money that left the gateway without us, which nobody else would notice. */
function reportLosses(payment, captures) {
  for (const c of captures) {
    const back = c.refundedPaise + c.refundPendingPaise;
    if (back > c.amountPaise)
      // Cashfree may take a refund from another payment of the order than the one it was meant for.
      logger.error('an order gave back more than it owed', { paymentId: payment.Id });
    else if (
      back &&
      payment.Outcome === PAYMENT_OUTCOMES.BOOKED &&
      c.gatewayPaymentId === payment.GatewayPaymentId
    )
      logger.error('the money of a ticket went back at the gateway', { paymentId: payment.Id });
  }
}

/**
 * @param {object} ctx
 * @param {number|string} paymentId internal id of the order's first payment
 * @param {{ status: 'NOT_FOUND'|'PENDING'|'CLOSED', gatewayOrderId?: string, captures: object[], neverMade?: boolean }} facts what the
 *   gateway itself answered (fetchOrderStatus), never what a browser or a webhook says. With `neverMade`: we stop
 *   trying to make the order
 * @returns {Promise<{ status: string, outcome: string|null, reason: string|null, bookingId: string|null }>}
 * @throws when it could not be finished: it has to be called again
 */
async function settle(ctx, paymentId, facts) {
  if (currentTransaction()) throw new Error('settle has transactions of its own');
  const captures = checked(facts);
  const at = { tenantId: ctx.tenantId, paymentId };
  if (captures.length) await settleCaptures(ctx, at, facts, captures);
  else await settleWithoutCapture(ctx, at, facts);

  const payment = await read(ctx, at);
  reportLosses(payment, captures);
  // Not thrown: these facts may only be older than another process's, and the next check asks again anyway.
  if (payment.CaptureSeenAtUtc && payment.Status !== PAYMENT_STATUS.CAPTURED)
    await noteFailure(ctx, at, new Error('the gateway does not show the money that was noted'), false);
  return {
    status: payment.Status,
    outcome: payment.Outcome,
    reason: payment.OutcomeReason,
    bookingId: payment.BookingId,
  };
}

module.exports = { settle };
