'use strict';
// The jobs that finish what a customer or the gateway left open (docs/payments.md → Reconciliation job, Refunds):
// the gateway's messages nobody finished, asking about payments that aren't settled, and sending back the money that got no ticket. Rows are found across
// companies; each one is then worked on in its own company's transactions, also when that company is suspended.
// tenancy-check: allow imported for taking due rows only, in the booking service's jobs
const { withTransaction, withSystemContext, withDeadlockRetry } = require('@cbp/db');
const { ServiceBusyError } = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { PAYMENT_STATUS, REFUND_STATUS } = require('@cbp/common/constants');
const { rows, count } = require('./query');
const { settle } = require('./settle');
const { configOf, createBudget } = require('./payment');
const { createWebhooks } = require('./webhooks');

// Calls to the gateway at once: one slow account must not delay the check that saves another customer's late payment.
const SLOTS = 10;
const PER_COMPANY = 4;
// No new rows after this; the next run goes on. Stopping the service waits for a run.
const RUN_MS = 25 * 1000;
const LOUD_AFTER_TRIES = 5;
// Second looks at payments that are settled already, per account. After a rush hundreds are due at once, and the
// gateway answers only 30 questions a minute about refunds: customers who are paying and refunds that are due need
// theirs. Over it, a look waits a minute.
const SECOND_LOOKS_PER_MINUTE = 15;

// Taken with a compare-and-set that moves the next check forward past any call we could still be waiting for, so no
// second worker asks about the same payment. Those that are settled last, then the orders nearest to their end first. Never an account of the other
// environment: a copy of the real database on a test server must not touch real money.
const TAKE_PAYMENTS_SQL = `DECLARE @due TABLE (Id BIGINT NOT NULL PRIMARY KEY, NextCheckAtUtc DATETIME2(3) NOT NULL);
INSERT INTO @due (Id, NextCheckAtUtc)
SELECT TOP ($slots) x.Id, x.NextCheckAtUtc
  FROM (SELECT p.Id, p.NextCheckAtUtc, ABS(DATEDIFF(SECOND, SYSUTCDATETIME(), p.OrderExpiresAtUtc)) AS Distance, CASE WHEN p.Status = 'CAPTURED' THEN 1 ELSE 0 END AS IsSettled,
               ISNULL(b.Running, 0) + ROW_NUMBER() OVER (PARTITION BY p.TenantId ORDER BY CASE WHEN p.Status = 'CAPTURED' THEN 1 ELSE 0 END, ABS(DATEDIFF(SECOND, SYSUTCDATETIME(), p.OrderExpiresAtUtc)), p.Id) AS Nth
          FROM dbo.Payment p
          JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId AND a.Environment = $environment
          LEFT JOIN OPENJSON($busy) WITH (TenantId INT, Running INT) b ON b.TenantId = p.TenantId
         WHERE p.NextCheckAtUtc <= SYSUTCDATETIME()) x
 WHERE x.Nth <= $perCompany
 ORDER BY x.IsSettled, x.Distance, x.Id;
UPDATE p SET NextCheckAtUtc = DATEADD(SECOND, $leaseSeconds, SYSUTCDATETIME())
OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.PublicId, INSERTED.Status, INSERTED.Provider, CONVERT(VARCHAR(23), INSERTED.NextCheckAtUtc, 126) AS Lease,
       a.TenantId AS AccountTenantId, a.PublicId AS AccountPublicId, a.Environment, a.MerchantId, a.SecretEncrypted, a.SecretOldEncrypted
  FROM @due d
  JOIN dbo.Payment p WITH (ROWLOCK) ON p.Id = d.Id
  JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId
 WHERE p.NextCheckAtUtc = d.NextCheckAtUtc
OPTION (LOOP JOIN, MAXDOP 1);`;

const PUT_OFF_SQL = `UPDATE dbo.Payment SET NextCheckAtUtc = DATEADD(SECOND, 60, SYSUTCDATETIME())
 WHERE TenantId = $tenantId AND Id = $paymentId AND NextCheckAtUtc = CAST($lease AS DATETIME2(3));
SELECT @@ROWCOUNT AS n;`;

// When to ask again; only where settle hasn't decided that itself (the lease is still there). Once 10 seconds after the
// order's end; every minute while an open payment's seats are still held, the last time shortly before that ends: a slow
// payment still gets its ticket. Then after as long as has passed since (a minute to 6 hours), and for the last time 72
// hours after the payment began. Money that is noted, and an order that is still open, are never given up. A last look the gateway
// didn't answer is tried for a week.
const NEXT_CHECK_SQL = `UPDATE p
   SET FailedTries = CASE WHEN $error IS NOT NULL THEN p.FailedTries + 1 WHEN x.Unsettled = 1 THEN p.FailedTries ELSE 0 END,
       LastError = CASE WHEN $error IS NOT NULL THEN LEFT($error, 300) WHEN x.Unsettled = 1 THEN p.LastError END,
       UpdatedAtUtc = SYSUTCDATETIME(),
       NextCheckAtUtc = CASE
         WHEN x.Unsettled = 1 THEN x.InAMinute
         WHEN x.AfterEnd > SYSUTCDATETIME() THEN CASE WHEN $error IS NOT NULL AND x.InAMinute < x.AfterEnd THEN x.InAMinute ELSE x.AfterEnd END
         WHEN $error IS NULL AND p.Status = 'CAPTURED' THEN CASE WHEN x.LastLook > SYSUTCDATETIME() THEN x.LastLook END
         WHEN x.LastLook > SYSUTCDATETIME() THEN CASE WHEN x.Later < x.LastLook THEN x.Later ELSE x.LastLook END
         WHEN p.Status IN ('CREATED', 'PENDING') OR ($error IS NOT NULL AND DATEADD(DAY, 7, p.CreatedAtUtc) > SYSUTCDATETIME()) THEN x.Later
       END
OUTPUT INSERTED.FailedTries AS n, CASE WHEN INSERTED.Status = 'CREATED' AND INSERTED.CaptureSeenAtUtc IS NULL AND INSERTED.CreatedAtUtc < DATEADD(DAY, -7, SYSUTCDATETIME()) THEN 1 ELSE 0 END AS IsLost
  FROM dbo.Payment p
 CROSS APPLY (SELECT DATEADD(SECOND, $settleSeconds - 45, p.OrderExpiresAtUtc) AS LastChance) c
 CROSS APPLY (SELECT CASE WHEN p.CaptureSeenAtUtc IS NOT NULL AND p.Status <> 'CAPTURED' THEN 1 ELSE 0 END AS Unsettled,
       DATEADD(SECOND, 60, SYSUTCDATETIME()) AS InAMinute, DATEADD(SECOND, 10, p.OrderExpiresAtUtc) AS AfterEnd, DATEADD(HOUR, 72, p.CreatedAtUtc) AS LastLook,
       CASE WHEN p.Status IN ('CREATED', 'PENDING') AND c.LastChance BETWEEN SYSUTCDATETIME() AND DATEADD(SECOND, 60, SYSUTCDATETIME()) THEN c.LastChance
       ELSE DATEADD(SECOND, CASE WHEN DATEDIFF(SECOND, p.OrderExpiresAtUtc, SYSUTCDATETIME()) < 60 OR (p.Status IN ('CREATED', 'PENDING') AND c.LastChance > SYSUTCDATETIME()) THEN 60
         WHEN DATEDIFF(SECOND, p.OrderExpiresAtUtc, SYSUTCDATETIME()) > 21600 THEN 21600
         ELSE DATEDIFF(SECOND, p.OrderExpiresAtUtc, SYSUTCDATETIME()) END, SYSUTCDATETIME()) END AS Later) x
 WHERE p.TenantId = $tenantId AND p.Id = $paymentId AND p.NextCheckAtUtc = CAST($lease AS DATETIME2(3));`;

const TAKE_EVENTS_SQL = `DECLARE @due TABLE (Id BIGINT NOT NULL PRIMARY KEY, NextTryAtUtc DATETIME2(3) NOT NULL);
INSERT INTO @due (Id, NextTryAtUtc)
SELECT TOP ($slots) x.Id, x.NextTryAtUtc
  FROM (SELECT e.Id, e.NextTryAtUtc, ISNULL(b.Running, 0) + ROW_NUMBER() OVER (PARTITION BY e.TenantId ORDER BY e.NextTryAtUtc, e.Id) AS Nth
          FROM dbo.PaymentWebhookEvent e
          JOIN dbo.PaymentGatewayConfig a ON a.TenantId = e.TenantId AND a.Id = e.PaymentGatewayConfigId AND a.Environment = $environment
          LEFT JOIN OPENJSON($busy) WITH (TenantId INT, Running INT) b ON b.TenantId = e.TenantId
         WHERE e.NextTryAtUtc <= SYSUTCDATETIME()) x
 WHERE x.Nth <= $perCompany
 ORDER BY x.NextTryAtUtc, x.Id;
UPDATE e SET NextTryAtUtc = DATEADD(SECOND, $leaseSeconds, SYSUTCDATETIME())
OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.PaymentGatewayConfigId, INSERTED.Provider, INSERTED.EventType, INSERTED.Receipt,
       a.TenantId AS AccountTenantId, a.PublicId AS AccountPublicId, a.Environment, a.MerchantId, a.SecretEncrypted, a.SecretOldEncrypted
  FROM @due d
  JOIN dbo.PaymentWebhookEvent e WITH (ROWLOCK) ON e.Id = d.Id
  JOIN dbo.PaymentGatewayConfig a ON a.TenantId = e.TenantId AND a.Id = e.PaymentGatewayConfigId
 WHERE e.NextTryAtUtc = d.NextTryAtUtc
OPTION (LOOP JOIN, MAXDOP 1);`;

// Again after as long as it has been here, a minute at least. After a day the payment's own checks have to do.
const EVENT_LATER_SQL = `UPDATE dbo.PaymentWebhookEvent
   SET NextTryAtUtc = CASE WHEN ReceivedAtUtc > DATEADD(DAY, -1, SYSUTCDATETIME())
         THEN DATEADD(SECOND, CASE WHEN DATEDIFF(SECOND, ReceivedAtUtc, SYSUTCDATETIME()) < 60 THEN 60 ELSE DATEDIFF(SECOND, ReceivedAtUtc, SYSUTCDATETIME()) END, SYSUTCDATETIME()) END
 WHERE TenantId = $tenantId AND Id = $eventRowId AND ProcessedAtUtc IS NULL;
SELECT @@ROWCOUNT AS n;`;

const TAKE_REFUNDS_SQL = `DECLARE @due TABLE (Id BIGINT NOT NULL PRIMARY KEY, NextAttemptAtUtc DATETIME2(3) NOT NULL);
INSERT INTO @due (Id, NextAttemptAtUtc)
SELECT TOP ($slots) x.Id, x.NextAttemptAtUtc
  FROM (SELECT r.Id, r.NextAttemptAtUtc, ISNULL(b.Running, 0) + ROW_NUMBER() OVER (PARTITION BY r.TenantId ORDER BY r.NextAttemptAtUtc, r.Id) AS Nth
          FROM dbo.Refund r
          JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
          JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId AND a.Environment = $environment
          LEFT JOIN OPENJSON($busy) WITH (TenantId INT, Running INT) b ON b.TenantId = r.TenantId
         WHERE r.NextAttemptAtUtc <= SYSUTCDATETIME()) x
 WHERE x.Nth <= $perCompany
 ORDER BY x.NextAttemptAtUtc, x.Id;
UPDATE r SET NextAttemptAtUtc = DATEADD(SECOND, $leaseSeconds, SYSUTCDATETIME())
OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.PublicId, INSERTED.Status, INSERTED.Attempt, INSERTED.AmountPaise, p.Provider, p.GatewayOrderId, p.GatewayPaymentId,
       a.TenantId AS AccountTenantId, a.PublicId AS AccountPublicId, a.Environment, a.MerchantId, a.SecretEncrypted, a.SecretOldEncrypted
  FROM @due d
  JOIN dbo.Refund r WITH (ROWLOCK) ON r.Id = d.Id
  JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
  JOIN dbo.PaymentGatewayConfig a ON a.TenantId = p.TenantId AND a.Id = p.PaymentGatewayConfigId
 WHERE r.NextAttemptAtUtc = d.NextAttemptAtUtc
OPTION (LOOP JOIN, MAXDOP 1);`;

// Every change names the attempt and the state it was decided on: a late answer to an earlier attempt changes nothing.
// One on its way is asked about after as long as it has been going: a minute to 6 hours. COALESCE and not ISNULL, which
// takes the type of the parameter: an empty one would cut the gateway's id short.
const REFUND_RESULT_SQL = `UPDATE dbo.Refund
   SET Status = $to, GatewayRefundId = COALESCE($gatewayRefundId, GatewayRefundId), AmountPaise = COALESCE(CAST($amountPaise AS BIGINT), AmountPaise),
       FailedTries = 0, LastError = $error, UpdatedAtUtc = SYSUTCDATETIME(),
       CompletedAtUtc = CASE WHEN $to IN ('SUCCEEDED', 'SETTLED_OUTSIDE') THEN SYSUTCDATETIME() END,
       NextAttemptAtUtc = CASE WHEN $to IN ('PENDING', 'SENT') THEN DATEADD(SECOND, CASE WHEN DATEDIFF(SECOND, CreatedAtUtc, SYSUTCDATETIME()) < 60 THEN 60
         WHEN DATEDIFF(SECOND, CreatedAtUtc, SYSUTCDATETIME()) > 21600 THEN 21600 ELSE DATEDIFF(SECOND, CreatedAtUtc, SYSUTCDATETIME()) END, SYSUTCDATETIME()) END
 WHERE TenantId = $tenantId AND Id = $refundId AND Attempt = $attempt AND Status = $from;
SELECT @@ROWCOUNT AS n;`;
// 1, 2, 4 … minutes, 6 hours at most.
const REFUND_FAILED_TRY_SQL = `UPDATE dbo.Refund SET FailedTries = FailedTries + 1, LastError = LEFT($error, 300), UpdatedAtUtc = SYSUTCDATETIME(),
       NextAttemptAtUtc = DATEADD(MINUTE, CASE WHEN FailedTries < 9 THEN POWER(2, FailedTries) ELSE 360 END, SYSUTCDATETIME())
OUTPUT INSERTED.FailedTries AS n
 WHERE TenantId = $tenantId AND Id = $refundId AND Attempt = $attempt AND Status = $from;`;

const textOf = (err) => String(err?.message ?? err);

/**
 * Works on due rows, a few at once, and takes the next one as soon as one is done.
 * @param {{ take: (room: object) => Promise<object[]>, work: (row: object) => Promise<void> }} job
 */
async function drain({ take, work }, { runMs = RUN_MS } = {}) {
  const running = new Map();
  const until = Date.now() + runMs;
  const result = { done: 0, failed: 0 };
  const begin = (row) => {
    const p = work(row)
      .then(
        () => (result.done += 1),
        () => (result.failed += 1),
      )
      .finally(() => running.delete(p));
    running.set(p, row.TenantId);
  };
  const busy = () => {
    const n = new Map();
    for (const tenantId of running.values()) n.set(tenantId, (n.get(tenantId) ?? 0) + 1);
    return JSON.stringify([...n].map(([TenantId, Running]) => ({ TenantId, Running })));
  };
  try {
    for (;;) {
      const slots = SLOTS - running.size;
      if (slots && Date.now() < until)
        (await take({ slots, perCompany: PER_COMPANY, busy: busy() })).forEach(begin);
      if (!running.size) return result;
      await Promise.race(running.keys());
    }
  } finally {
    // Also when taking rows failed: nothing goes on behind a job that has ended.
    while (running.size) await Promise.race(running.keys());
  }
}

/** @param {{ gateways: { of: Function }, secrets: object, env: object }} deps env: validated config with parts.gateway */
function createPaymentJobs({ gateways, secrets, env }) {
  // Longer than all calls of one operation together.
  const { processEvent } = createWebhooks({ gateways, secrets, env });
  const settleSeconds = env.PAYMENT_SETTLE_SECONDS;
  const leaseSeconds = Math.ceil((env.OUTBOUND_TIMEOUT_MS ?? 0) / 1000) + 30;
  const taking = (name, sql) => (room) =>
    withDeadlockRetry(() =>
      // tenancy-check: allow a background job over every company's rows; never reached from a request
      withSystemContext(`job:${name}`, () =>
        rows(sql, { ...room, leaseSeconds, environment: env.PAYMENT_ENVIRONMENT }),
      ),
    );
  const inCompany = (ctx, fn) => withDeadlockRetry(() => withTransaction(ctx, fn));

  async function finishEvent(row) {
    try {
      await processEvent(row);
    } catch (err) {
      logger.warn('a webhook could not be finished; it is tried again', { eventRowId: row.Id, err });
      await inCompany({ tenantId: row.TenantId }, () =>
        count(EVENT_LATER_SQL, { tenantId: row.TenantId, eventRowId: row.Id }),
      );
      throw err;
    }
  }

  const secondLooks = createBudget();

  async function checkPayment(row) {
    const ctx = { tenantId: row.TenantId };
    if (row.Status === PAYMENT_STATUS.CAPTURED) {
      if (!secondLooks.has(row.AccountPublicId, SECOND_LOOKS_PER_MINUTE)) {
        await inCompany(ctx, () =>
          count(PUT_OFF_SQL, { tenantId: row.TenantId, paymentId: row.Id, lease: row.Lease }),
        );
        return;
      }
      secondLooks.use(row.AccountPublicId);
    }
    const next = (error) =>
      inCompany(ctx, () =>
        rows(NEXT_CHECK_SQL, {
          tenantId: row.TenantId,
          paymentId: row.Id,
          lease: row.Lease,
          error,
          settleSeconds,
        }),
      );
    let facts;
    try {
      facts = await gateways
        .of(row.Provider)
        .fetchOrderStatus({ tenantConfig: configOf(secrets, row), receipt: row.PublicId });
    } catch (err) {
      const [stored] = await next(textOf(err));
      // An account whose keys never worked: nobody was sent to pay, so it isn't asked about for ever.
      if (stored?.IsLost) await settle(ctx, row.Id, { status: 'CLOSED', captures: [] });
      const level = stored?.n >= LOUD_AFTER_TRIES ? 'error' : 'warn';
      logger[level]('a payment could not be checked; it is tried again', {
        paymentId: row.Id,
        tries: stored?.n,
        err,
      });
      throw err;
    }
    // When this throws it has counted the try and kept the next check.
    await settle(ctx, row.Id, facts);
    await next(null);
  }

  async function sendOrAsk(row, refundRef) {
    const gateway = gateways.of(row.Provider);
    const at = { tenantConfig: configOf(secrets, row), gatewayOrderId: row.GatewayOrderId, refundRef };
    if (row.Status === REFUND_STATUS.SENT) return gateway.fetchRefundStatus(at);
    return gateway.createRefund({
      ...at,
      gatewayPaymentId: row.GatewayPaymentId,
      amountPaise: Number(row.AmountPaise),
    });
  }

  // From the adapter's words to ours. NOT_FOUND: the gateway doesn't know what it accepted, so it is sent again under
  // the same reference, which can't pay twice.
  const NEXT_STATUS = {
    PENDING: REFUND_STATUS.SENT,
    SUCCEEDED: REFUND_STATUS.SUCCEEDED,
    FAILED: REFUND_STATUS.FAILED,
    REFUNDED_OUTSIDE: REFUND_STATUS.SETTLED_OUTSIDE,
    NOT_FOUND: REFUND_STATUS.PENDING,
  };

  async function handleRefund(row) {
    const ctx = { tenantId: row.TenantId };
    const at = { tenantId: row.TenantId, refundId: row.Id, attempt: row.Attempt, from: row.Status };
    try {
      const answer = await sendOrAsk(row, `${row.PublicId}-${row.Attempt}`);
      const to = NEXT_STATUS[answer.status];
      if (!to) throw new Error('unknown refund status');
      if (answer.status === 'FAILED' || answer.status === 'NOT_FOUND')
        logger.error('the gateway did not make a refund', { refundId: row.Id, status: answer.status });
      await inCompany(ctx, () =>
        count(REFUND_RESULT_SQL, {
          ...at,
          to,
          gatewayRefundId: answer.gatewayRefundId ?? null,
          amountPaise: answer.amountPaise ?? null,
          error: to === REFUND_STATUS.FAILED ? 'The gateway refused or cancelled the refund.' : null,
        }),
      );
    } catch (err) {
      const [stored] = await inCompany(ctx, () => rows(REFUND_FAILED_TRY_SQL, { ...at, error: textOf(err) }));
      const loud = stored?.n >= LOUD_AFTER_TRIES || !(err instanceof ServiceBusyError);
      logger[loud ? 'error' : 'warn']('a refund could not be sent or checked; it is tried again', {
        refundId: row.Id,
        tries: stored?.n,
        err,
      });
      throw err;
    }
  }

  return {
    finishWebhooks: (opts) =>
      drain({ take: taking('finishWebhooks', TAKE_EVENTS_SQL), work: finishEvent }, opts),
    reconcilePayments: (opts) =>
      drain({ take: taking('reconcilePayments', TAKE_PAYMENTS_SQL), work: checkPayment }, opts),
    sendRefunds: (opts) => drain({ take: taking('sendRefunds', TAKE_REFUNDS_SQL), work: handleRefund }, opts),
  };
}

module.exports = { createPaymentJobs, drain };
