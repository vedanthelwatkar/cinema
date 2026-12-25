'use strict';
// Messages of the payment gateway (docs/payments.md → Webhook). A message is only a reason to look: what happened to
// the money is always asked at the gateway. It is stored before it is answered, so one that we can't finish now is
// finished by the job.
const { withDetachedTransaction, withDeadlockRetry } = require('@cbp/db');
const { findPaymentAccount } = require('@cbp/db/system');
const { ServiceBusyError } = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { rows, count } = require('./query');
const { settle } = require('./settle');
const { configOf, createBudget } = require('./payment');

// Cashfree answers 100 questions a minute about the payments of an account's orders, and waiting customers and the
// other jobs ask too. A message over this waits for the job. One count for the route and the job of this process.
const QUESTIONS_PER_MINUTE = 50;
const budget = createBudget();

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// The same message twice, also at the same moment, is one row; the row there is says whether it is finished. One that
// is about no order needs no work, and one the job gave up gets the job back. Every text is cast: with the driver's
// NVARCHAR the unique index can't be sought, and the range lock would cover every message of the company.
const STORE_SQL = `DECLARE @gatewayName VARCHAR(20) = $provider, @messageId VARCHAR(100) = $eventId;
INSERT INTO dbo.PaymentWebhookEvent (TenantId, PaymentGatewayConfigId, Provider, EventId, EventType, GatewayOrderId, Receipt, ProcessedAtUtc, NextTryAtUtc)
SELECT $tenantId, $accountId, @gatewayName, @messageId, $type, $gatewayOrderId, $receipt,
       CASE WHEN $receipt IS NULL THEN SYSUTCDATETIME() END, CASE WHEN $receipt IS NOT NULL THEN DATEADD(SECOND, 20, SYSUTCDATETIME()) END
 WHERE NOT EXISTS (SELECT 1 FROM dbo.PaymentWebhookEvent WITH (UPDLOCK, HOLDLOCK)
        WHERE TenantId = $tenantId AND Provider = @gatewayName AND EventId = @messageId);
IF @@ROWCOUNT = 0
  UPDATE dbo.PaymentWebhookEvent SET NextTryAtUtc = DATEADD(SECOND, 20, SYSUTCDATETIME())
   WHERE TenantId = $tenantId AND Provider = @gatewayName AND EventId = @messageId AND ProcessedAtUtc IS NULL AND NextTryAtUtc IS NULL;
SELECT Id, ProcessedAtUtc FROM dbo.PaymentWebhookEvent
 WHERE TenantId = $tenantId AND Provider = @gatewayName AND EventId = @messageId;`;

// The account it came for must be the one that took the payment.
const PAYMENT_SQL = `SELECT Id, HoldId FROM dbo.Payment
 WHERE TenantId = $tenantId AND PublicId = CAST($receipt AS UNIQUEIDENTIFIER) AND PaymentGatewayConfigId = $accountId AND DuplicateOfId IS NULL;`;

// It may be about a refund that is on its way: the refund job asks now instead of after its long gap.
const ASK_REFUNDS_SQL = `UPDATE r SET NextAttemptAtUtc = SYSUTCDATETIME()
  FROM dbo.Payment p
  JOIN dbo.Refund r ON r.TenantId = p.TenantId AND r.PaymentId = p.Id
 WHERE p.TenantId = $tenantId AND p.HoldId = $holdId AND (p.Id = $paymentId OR p.DuplicateOfId = $paymentId)
   AND r.Status = 'SENT' AND r.NextAttemptAtUtc > SYSUTCDATETIME();
SELECT @@ROWCOUNT AS n;`;

const DONE_SQL = `UPDATE dbo.PaymentWebhookEvent SET ProcessedAtUtc = SYSUTCDATETIME(), NextTryAtUtc = NULL
 WHERE TenantId = $tenantId AND Id = $eventRowId AND ProcessedAtUtc IS NULL;
SELECT @@ROWCOUNT AS n;`;

/** @param {{ gateways: { of: Function }, secrets: object, env: object }} deps env: validated config with parts.gateway */
function createWebhooks({ gateways, secrets, env }) {
  // Never tied to the gateway's request: it has been answered, or its sender may hang up.
  const inCompany = (ctx, fn) => withDeadlockRetry(() => withDetachedTransaction(ctx, fn));

  /**
   * Does what a stored message asks for. Safe to repeat, also at the same moment.
   * @param {object} event a row of PaymentWebhookEvent with its account (as configOf takes it)
   * @throws when it could not be finished: it has to be called again
   */
  async function processEvent(event) {
    const ctx = { tenantId: event.TenantId };
    const at = { tenantId: event.TenantId };
    const [payment] = UUID.test(event.Receipt)
      ? await inCompany(ctx, () =>
          rows(PAYMENT_SQL, { ...at, receipt: event.Receipt, accountId: event.PaymentGatewayConfigId }),
        )
      : [];
    if (payment) {
      if (!budget.has(event.AccountPublicId, QUESTIONS_PER_MINUTE))
        throw new ServiceBusyError('Too many messages of this account.', { reason: 'GATEWAY' }, 60);
      budget.use(event.AccountPublicId);
      const gateway = gateways.of(event.Provider);
      const facts = await gateway.fetchOrderStatus({
        tenantConfig: configOf(secrets, event),
        receipt: event.Receipt,
      });
      await settle(ctx, payment.Id, facts);
      await inCompany(ctx, () =>
        count(ASK_REFUNDS_SQL, { ...at, paymentId: payment.Id, holdId: payment.HoldId }),
      );
      // They may tell us a moment before their own answers show it.
      if (gateway.reportsPayment(event.EventType) && !facts.captures.length)
        throw new Error('the gateway does not show the payment it told us about yet');
    } else
      logger.error('the gateway sent a message about an order that is not ours', { eventRowId: event.Id });
    await inCompany(ctx, () => count(DONE_SQL, { ...at, eventRowId: event.Id }));
  }

  /**
   * A message as it came in. Whoever calls answers first and then runs `work`.
   * @param {{ provider: string, accountId: string, rawBody: Buffer, headers: object }} message
   * @returns {Promise<{ tenantId: number, work: (() => Promise<void>)|null }|null>} null: not from the gateway
   */
  async function receiveWebhook({ provider, accountId, rawBody, headers }) {
    const refuse = (reason, of) => {
      logger.warn('a webhook was refused', { reason, tenantId: of?.TenantId, paymentAccountId: of?.Id });
      return null;
    };
    if (!UUID.test(accountId)) return refuse('UNKNOWN_ACCOUNT');
    if (!rawBody?.length) return refuse('NO_RAW_BODY');
    const account = await findPaymentAccount({
      publicId: accountId,
      provider,
      environment: env.PAYMENT_ENVIRONMENT,
    });
    if (!account) return refuse('UNKNOWN_ACCOUNT');
    const message = gateways
      .of(account.Provider)
      .verifyWebhook({ tenantConfig: configOf(secrets, account), rawBody, headers });
    if (!message.valid) return refuse(message.reason, account);

    const { eventId, type, gatewayOrderId, receipt } = message;
    const bind = { tenantId: account.TenantId, accountId: account.Id, provider: account.Provider };
    const [stored] = await inCompany({ tenantId: account.TenantId }, () =>
      rows(STORE_SQL, { ...bind, eventId, type, gatewayOrderId, receipt }),
    );
    const event = {
      ...account,
      Id: stored.Id,
      PaymentGatewayConfigId: account.Id,
      EventType: type,
      Receipt: receipt,
    };
    return {
      tenantId: account.TenantId,
      // A message that came before but wasn't finished is worked on again.
      work: stored.ProcessedAtUtc ? null : () => processEvent(event),
    };
  }

  return { receiveWebhook, processEvent };
}

module.exports = { createWebhooks };
