'use strict';
// The payment gateway account of each company (docs/payments.md → Credentials). The secret key goes in and never comes
// out: no answer, audit row or log has it. An account that took payments is never changed into another one, because its
// refunds and messages belong to it; it is deactivated and a new one is made.
const { randomUUID, timingSafeEqual, createHash } = require('node:crypto');
const { withTransaction, withTenant, getModels, LOCK, UniqueConstraintError } = require('@cbp/db');
const { fieldError, staleWrite, NotFoundError, ConflictError, CODES } = require('@cbp/common/errors');
const { createGatewaySecrets, SECRET_COLUMNS } = require('@cbp/common/gatewaySecrets');
const { GATEWAY_PROVIDERS } = require('@cbp/common/constants');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const { assertTenantWide } = require('./tenantWide');
const { ACCOUNT_SORT } = require('../validators/paymentAccounts.validators');

const ENTITY = 'payment-account';
const ATTRIBUTES = [
  'Id',
  'CompanyId',
  'Provider',
  'Environment',
  'MerchantId',
  'IsActive',
  'CreatedAtUtc',
  'UpdatedAtUtc',
  'RowVersion',
];

/** `environment`: the installation's; an account of the other one stays, for its old payments, but takes no new ones. */
const dtoOf = (environment) => (row) => ({
  id: row.Id,
  companyId: row.CompanyId ?? null,
  provider: row.Provider,
  environment: row.Environment,
  appId: row.MerchantId,
  isActive: Boolean(row.IsActive),
  isInUse: Boolean(row.IsActive) && row.Environment === environment,
  createdAtUtc: new Date(row.CreatedAtUtc).toISOString(),
  updatedAtUtc: new Date(row.UpdatedAtUtc).toISOString(),
  rowVersion: Buffer.from(row.RowVersion).toString('base64'),
});
const digest = (text) => createHash('sha256').update(text).digest();

/** One account in use per company: the index decides, also when two people save at the same moment. */
const inUse = (err) =>
  err instanceof UniqueConstraintError
    ? new ConflictError(
        CODES.CONFLICT,
        'This company already has a payment account in use. Deactivate that one first.',
        { reason: 'ACCOUNT_EXISTS' },
      )
    : err;

/** @param {{ env: object }} deps validated config: parts.credentials and parts.gateway */
function createPaymentAccounts({ env }) {
  const secrets = createGatewaySecrets(env);
  const toDto = dtoOf(env.PAYMENT_ENVIRONMENT);
  const model = () => getModels().PaymentGatewayConfig;

  /**
   * An App ID is stored once. A second row for the same merchant would leave the payments of the first with an old key
   * after the next change of key, or send one company's money to another. One at a time per tenant, by its own row.
   */
  async function assertNewAppId(ctx, appId) {
    await getModels().Tenant.findOne({ where: { Id: ctx.tenantId }, attributes: ['Id'], ...LOCK.UPDATE });
    const same = await model().findOne({
      where: withTenant(ctx, { MerchantId: appId, Environment: env.PAYMENT_ENVIRONMENT }),
      attributes: ['Id'],
      ...LOCK.COMMITTED,
    });
    if (same)
      throw new ConflictError(
        CODES.DUPLICATE,
        'This App ID is already stored. Activate that account or change its key.',
        { field: 'appId' },
      );
  }

  async function find(ctx, id, attributes = ATTRIBUTES) {
    const row = await model().findOne({ where: withTenant(ctx, { Id: id }), attributes });
    if (!row) throw new NotFoundError();
    return row;
  }

  async function assertCompany(ctx, companyId) {
    if (companyId === null || companyId === undefined) return true;
    const company = await getModels().Company.findOne({
      where: withTenant(ctx, { Id: companyId, IsActive: true }),
      attributes: ['Id'],
      ...LOCK.HOLD,
    });
    return Boolean(company);
  }

  /** Every write: head office only, compare-and-set on the RowVersion, audited in the same transaction. */
  function change(ctx, id, rowVersion, action, valuesOf) {
    assertTenantWide(ctx, 'Payment accounts belong to a whole company');
    return withTransaction(ctx, async () => {
      const row = await find(ctx, id, [...new Set([...ATTRIBUTES, ...SECRET_COLUMNS])]);
      const values = { ...(await valuesOf(row)), UpdatedBy: ctx.userId };
      const [n] = await model().update(values, {
        where: withTenant(ctx, { Id: id, RowVersion: Buffer.from(rowVersion, 'base64') }),
        fields: [...Object.keys(values), 'UpdatedAtUtc'],
      });
      if (n !== 1) throw staleWrite();
      const after = toDto(await find(ctx, id));
      await audit(ctx, { action, entity: ENTITY, entityId: id, before: toDto(row), after });
      return after;
    }).catch((err) => {
      throw inUse(err);
    });
  }

  return {
    listAccounts: (ctx, query) =>
      withTransaction(ctx, async () => {
        const where = {};
        if (query.companyId) where.CompanyId = query.companyId;
        if (query.isActive !== undefined) where.IsActive = query.isActive;
        const { rows, count } = await model().findAndCountAll({
          where: withTenant(ctx, where),
          attributes: ATTRIBUTES,
          ...toFindOptions(query, ACCOUNT_SORT),
        });
        return pageResult(rows.map(toDto), count, query);
      }),

    getAccount: (ctx, id) => withTransaction(ctx, async () => toDto(await find(ctx, id))),

    async createAccount(ctx, { companyId, appId, secretKey }) {
      assertTenantWide(ctx, 'Payment accounts belong to a whole company');
      return withTransaction(ctx, async () => {
        if (!(await assertCompany(ctx, companyId)))
          throw fieldError('body.companyId', 'does not exist or is inactive', 'ref.invalid');
        await assertNewAppId(ctx, appId);
        const account = { TenantId: ctx.tenantId, PublicId: randomUUID() };
        const { Id } = await model().create({
          ...account,
          CompanyId: companyId,
          Provider: GATEWAY_PROVIDERS.CASHFREE,
          Environment: env.PAYMENT_ENVIRONMENT,
          MerchantId: appId,
          ...secrets.first(account, secretKey),
          IsActive: true,
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        });
        const after = toDto(await find(ctx, Id));
        await audit(ctx, { action: 'PAYMENT_ACCOUNT_CREATED', entity: ENTITY, entityId: Id, after });
        return after;
      }).catch((err) => {
        throw inUse(err);
      });
    },

    changeKey: (ctx, id, { rowVersion, secretKey }) =>
      change(ctx, id, rowVersion, 'PAYMENT_ACCOUNT_KEY_CHANGED', (row) => {
        // The same key again would push out the earlier one, which messages on their way are still signed with.
        if (timingSafeEqual(digest(secrets.credentials(row).secretKey), digest(secretKey)))
          throw fieldError('body.secretKey', 'is the key this account already uses', 'any.invalid');
        return secrets.changed(row, secretKey);
      }),

    activateAccount: (ctx, id, { rowVersion }) =>
      change(ctx, id, rowVersion, 'PAYMENT_ACCOUNT_ACTIVATED', async (row) => {
        if (row.Environment !== env.PAYMENT_ENVIRONMENT)
          throw new ConflictError(
            CODES.CONFLICT,
            row.Environment === 'SANDBOX'
              ? 'This is a test account, and this installation takes real payments.'
              : 'This account takes real payments, and this installation is for tests.',
            { reason: 'OTHER_ENVIRONMENT' },
          );
        if (!(await assertCompany(ctx, row.CompanyId)))
          throw new ConflictError(CODES.CONFLICT, 'The company of this account is inactive.', {
            reason: 'REF_INACTIVE',
            field: 'companyId',
          });
        return { IsActive: true };
      }),

    deactivateAccount: (ctx, id, { rowVersion }) =>
      change(ctx, id, rowVersion, 'PAYMENT_ACCOUNT_DEACTIVATED', () => ({ IsActive: false })),
  };
}

module.exports = { createPaymentAccounts };
