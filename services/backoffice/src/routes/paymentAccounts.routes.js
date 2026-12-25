'use strict';
// /api/admin/payment-accounts — the payment gateway account of each company (module Settings). The secret key can be
// set and changed, never read.
const { MODULES, ACTIONS, GATEWAY_PROVIDERS, GATEWAY_ENVIRONMENTS } = require('@cbp/common/constants');
const { routeTable, pageOf } = require('@cbp/common/http/routeTable');
const { createPaymentAccounts } = require('../services/paymentAccounts.service');
const v = require('../validators/paymentAccounts.validators');

const SETTINGS = MODULES.Settings;
const { read, create, edit } = ACTIONS;
const CONFLICTS = 'STALE_WRITE, CONFLICT (ACCOUNT_EXISTS, REF_INACTIVE, OTHER_ENVIRONMENT)';

const table = (s) =>
  routeTable({
    base: '/api/admin/payment-accounts',
    tag: 'Payment accounts',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [SETTINGS, read],
        schema: v.list,
        operationId: 'listPaymentAccounts',
        summary: 'Payment gateway accounts, newest first, without their secret keys',
        response: 'PaymentAccountPage',
        handler: (req) => s.listAccounts(req.ctx, req.query),
      },
      {
        method: 'get',
        path: '/:id',
        perm: [SETTINGS, read],
        schema: v.get,
        operationId: 'getPaymentAccount',
        summary: 'One account, without its secret key',
        response: 'PaymentAccount',
        handler: (req) => s.getAccount(req.ctx, req.params.id),
      },
      {
        method: 'post',
        path: '/',
        created: true,
        perm: [SETTINGS, create],
        schema: v.create,
        operationId: 'createPaymentAccount',
        summary:
          'The Cashfree account of a company, or with companyId null of every company without its own. One in use per company; head office only',
        response: 'PaymentAccount',
        conflict: 'DUPLICATE (appId), CONFLICT (ACCOUNT_EXISTS)',
        handler: (req) => s.createAccount(req.ctx, req.body),
      },
      {
        method: 'post',
        path: '/:id/change-key',
        perm: [SETTINGS, edit],
        schema: v.changeKey,
        operationId: 'changePaymentAccountKey',
        summary:
          'A new secret key of the same account; messages signed with the one before are still accepted',
        response: 'PaymentAccount',
        conflict: CONFLICTS,
        handler: (req) => s.changeKey(req.ctx, req.params.id, req.body),
      },
      ...['activate', 'deactivate'].map((verb) => ({
        method: 'post',
        path: `/:id/${verb}`,
        perm: [SETTINGS, edit],
        schema: v.toggle,
        operationId: `${verb}PaymentAccount`,
        summary:
          verb === 'activate'
            ? 'Take payments with this account'
            : 'Take no new payments with this account; those it took are still settled and refunded with it. The company does not move to the account for all',
        response: 'PaymentAccount',
        conflict: CONFLICTS,
        handler: (req) => s[`${verb}Account`](req.ctx, req.params.id, req.body),
      })),
    ],
  });

const text = { type: 'string' };
const time = { type: 'string', format: 'date-time' };
const properties = {
  id: { type: 'integer' },
  companyId: { type: 'integer', nullable: true },
  provider: { type: 'string', enum: Object.values(GATEWAY_PROVIDERS) },
  environment: { type: 'string', enum: Object.values(GATEWAY_ENVIRONMENTS) },
  appId: text,
  isActive: { type: 'boolean' },
  isInUse: { type: 'boolean', description: 'Active, and of the environment this installation uses' },
  createdAtUtc: time,
  updatedAtUtc: time,
  rowVersion: text,
};
const SCHEMAS = {
  PaymentAccount: { type: 'object', required: Object.keys(properties), properties },
  PaymentAccountPage: pageOf('PaymentAccount'),
};

function mountPaymentAccounts(app, { env, ...deps }) {
  table(createPaymentAccounts({ env })).mount(app, deps);
}

/** OpenAPI from the same Joi schemas. */
const paymentAccountsOpenApi = () => ({ paths: table({}).openapi(), schemas: SCHEMAS });

module.exports = { mountPaymentAccounts, paymentAccountsOpenApi };
