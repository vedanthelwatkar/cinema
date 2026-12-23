'use strict';
// /api/admin/tax — tax policies (versioned drafts → published), show tax rules (append-only per
// cinema) and the simulator (docs/tax-engine.md → Admin API). Permission module Tax:
// read for lists, details and the simulator (it changes nothing); create for a new
// draft or show tax rule; edit for every other write including publish (D99; approval workflows are
// out of scope).
const {
  MODULES,
  ACTIONS,
  TAX_SCOPES,
  TAX_POLICY_STATUS,
  TAX_DISPLAY_STATUS,
} = require('@cbp/common/constants');
const { routeTable, pageOf } = require('../http/routeTable');
const { createTaxService } = require('../services/tax.service');
const { createTaxBreakup } = require('../services/taxBreakup.service');
const { PROVIDERS } = require('@cbp/tax');
const v = require('../validators/tax.validators');
const { toOpenApi } = require('../masters/fields');
const Joi = require('joi');

const T = MODULES.Tax;
const { read, create, edit } = ACTIONS;
const BASE = '/api/admin/tax';

function table(s) {
  return routeTable({
    base: BASE,
    tag: 'Tax',
    routes: [
      {
        method: 'get',
        path: '/policies',
        perm: [T, read],
        schema: v.policies.list,
        operationId: 'listTaxPolicies',
        summary: 'Tax policies, paginated; status filter is the derived DRAFT/SCHEDULED/ACTIVE/EXPIRED',
        response: 'TaxPolicyPage',
        handler: (req) => s.listPolicies(req.ctx, req.query),
      },
      {
        method: 'post',
        path: '/policies',
        created: true,
        perm: [T, create],
        schema: v.policies.create,
        operationId: 'createTaxPolicy',
        summary:
          'Start a draft version for a scope (INDIA: GST slabs; STATE: components and LBET). One draft per scope (409 DRAFT_EXISTS)',
        response: 'TaxPolicyDetail',
        conflict: 'CONFLICT (DRAFT_EXISTS)',
        handler: (req) => s.createPolicy(req.ctx, req.body),
      },
      {
        method: 'get',
        path: '/policies/:id',
        perm: [T, read],
        schema: v.policies.get,
        operationId: 'getTaxPolicy',
        summary: 'One policy with slabs, components, LBET rates and what would block publishing',
        response: 'TaxPolicyDetail',
        handler: (req) => s.getPolicy(req.ctx, req.params.id),
      },
      {
        method: 'put',
        path: '/policies/:id',
        perm: [T, edit],
        schema: v.policies.update,
        operationId: 'updateTaxPolicy',
        summary:
          'Replace a draft as a whole; send its rowVersion. Published policies never change (409 PUBLISHED)',
        response: 'TaxPolicyDetail',
        conflict: 'STALE_WRITE or CONFLICT (PUBLISHED)',
        handler: (req) => s.updatePolicy(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/policies/:id/copy',
        created: true,
        perm: [T, create],
        schema: v.policies.copy,
        operationId: 'copyTaxPolicy',
        summary: 'Copy any version as the next draft of its scope (the way to change a published policy)',
        response: 'TaxPolicyDetail',
        conflict: 'CONFLICT (DRAFT_EXISTS)',
        handler: (req) => s.copyPolicy(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/policies/:id/publish',
        perm: [T, edit],
        schema: v.policies.publish,
        operationId: 'publishTaxPolicy',
        summary:
          'Publish a draft: refused while GST slabs leave a gap/overlap or LBET is incomplete (409 PUBLISH_BLOCKED with problems), if it starts no later than the current version (OVERLAP) or in the past (BACKDATED). Closes the previous version at its start',
        response: 'TaxPolicyDetail',
        conflict:
          'STALE_WRITE or CONFLICT (PUBLISH_BLOCKED, REF_INACTIVE, BASIS_CHANGE, OVERLAP, BACKDATED, PUBLISHED)',
        handler: (req) => s.publishPolicy(req.ctx, req.params.id, req.body),
      },
      {
        method: 'delete',
        path: '/policies/:id',
        status: 204,
        perm: [T, edit],
        schema: v.policies.discard,
        operationId: 'discardTaxPolicy',
        summary: 'Discard a draft; rowVersion in the query',
        response: null,
        conflict: 'STALE_WRITE or CONFLICT (PUBLISHED)',
        handler: (req) => s.discardPolicy(req.ctx, req.params.id, req.query),
      },
      {
        method: 'get',
        path: '/show-tax-rules',
        perm: [T, read],
        schema: v.showTaxRules.list,
        operationId: 'listShowTaxRules',
        summary: 'Show tax rules (per cinema, newest first); cinema-restricted staff see only their cinemas',
        response: 'ShowTaxRulePage',
        handler: (req) => s.listShowTaxRules(req.ctx, req.query),
      },
      {
        method: 'post',
        path: '/show-tax-rules',
        created: true,
        perm: [T, create],
        schema: v.showTaxRules.create,
        operationId: 'createShowTaxRule',
        summary:
          'Add the next show tax rule for a cinema (append-only): it must start after the latest rule and not in the past; the latest rule ends where it starts. Replacing an existing amount also needs Tax:edit',
        response: 'ShowTaxRule',
        conflict: 'STALE_WRITE or CONFLICT (OVERLAP, BACKDATED)',
        handler: (req) => s.createShowTaxRule(req.ctx, req.body),
      },
      {
        method: 'post',
        path: '/simulate',
        perm: [T, read],
        schema: v.simulate,
        operationId: 'simulateTax',
        summary:
          'Tax breakup of one ticket at a cinema, price and time with the policies that apply (or a draft in place of its scope); 422 when no slab covers the price or the price cannot carry its charges',
        response: 'TaxSimulation',
        unprocessable:
          'UNPROCESSABLE (details.reason: the tax calculator code, e.g. NO_GST_SLAB, PRICE_BELOW_CHARGES)',
        handler: (req) => s.simulate(req.ctx, req.body),
      },
      {
        method: 'post',
        path: '/breakup',
        perm: [T, read],
        schema: v.breakup,
        operationId: 'getTaxBreakup',
        summary:
          "Tax breakup of one ticket from the active tax provider: the client's tax procedure once connected, else the in-house engine (never in production)",
        response: 'TaxBreakup',
        unprocessable:
          'UNPROCESSABLE (details.reason: TAX_NOT_CONFIGURED, TAX_STATE_CODE_MISSING, TAX_RATE_NOT_FOUND, PRICE_BELOW_CHARGES, PRICE_NOT_TAXABLE, BAD_TAX_RESULT or a tax calculator code)',
        handler: (req) => s.breakup(req.ctx, req.body),
      },
    ],
  });
}

const int = { type: 'integer' };
const str = { type: 'string' };
const nint = { type: 'integer', nullable: true };
const nstr = { type: 'string', nullable: true };
const dt = { type: 'string', format: 'date-time' };
const ndt = { ...dt, nullable: true };
const bool = { type: 'boolean' };
const obj = (properties) => ({ type: 'object', required: Object.keys(properties), properties });
const arr = (items) => ({ type: 'array', items });
const problem = {
  type: 'object',
  required: ['type'],
  properties: { type: str, fromPaise: int, toPaise: nint, index: int, filmType: str },
};
const policyProps = {
  id: int,
  scope: { type: 'string', enum: Object.values(TAX_SCOPES) },
  stateId: nint,
  name: str,
  version: int,
  status: { type: 'string', enum: Object.values(TAX_POLICY_STATUS) },
  displayStatus: { type: 'string', enum: Object.values(TAX_DISPLAY_STATUS) },
  effectiveFromUtc: dt,
  effectiveToUtc: ndt,
  dateBasis: str,
  roundingMode: str,
  description: nstr,
  publishedAtUtc: ndt,
  publishedBy: nint,
  rowVersion: str,
  createdAtUtc: dt,
  updatedAtUtc: dt,
};
const policyInput = toOpenApi(Joi.object(v.policies.create.body));
const SCHEMAS = {
  TaxPolicy: obj(policyProps),
  TaxPolicyPage: pageOf('TaxPolicy'),
  TaxPolicyDetail: obj({
    ...policyProps,
    lbet: obj({
      enabled: bool,
      rateMode: nstr,
      fixedRateBp: nint,
      method: nstr,
      deductCgst: bool,
      deductSgst: bool,
      deductServiceCharge: bool,
      deductTmc: bool,
      deductCess: bool,
    }),
    slabs: policyInput.properties.slabs,
    components: policyInput.properties.components,
    lbetRates: arr(obj({ filmType: str, rateBp: int })),
    problems: obj({ slabs: arr(problem), lbet: arr(problem) }),
  }),
  ShowTaxRule: obj({
    id: int,
    cinemaId: int,
    version: int,
    amountPaise: int,
    effectiveFromUtc: dt,
    effectiveToUtc: ndt,
    remarks: nstr,
    createdAtUtc: dt,
    createdBy: nint,
  }),
  ShowTaxRulePage: pageOf('ShowTaxRule'),
  TaxBreakup: obj({
    provider: { type: 'string', enum: [PROVIDERS.PROCEDURE, PROVIDERS.IN_HOUSE] },
    sellingPricePaise: int,
    components: arr(obj({ code: str, amountPaise: int })),
    netTicketPaise: int,
    // Already inside netTicketPaise: what the procedure's own rounding left over.
    roundingPaise: int,
    // null from the in-house engine, which knows no rebates.
    rebatePaise: nint,
    receivablePaise: nint,
  }),
  TaxSimulation: obj({
    sellingPricePaise: int,
    rounding: str,
    filmType: nstr,
    gst: obj({ cgstBp: int, sgstBp: int, cgstPaise: int, sgstPaise: int }),
    components: arr(obj({ type: str, basis: str, netPaise: int, grossPaise: int, gstPaise: int })),
    lbet: obj({ applied: bool, basePaise: int, rateBp: int, amountPaise: int, method: nstr }),
    netTicketPaise: int,
    policies: obj({
      india: { ...obj({ id: int, name: str, version: int, status: str }), nullable: true },
      state: { ...obj({ id: int, name: str, version: int, status: str }), nullable: true },
    }),
    showTax: {
      ...obj({ ruleId: int, version: int, amountPaise: int, perShow: bool }),
      nullable: true,
    },
  }),
};

function mountTax(app, { env, procedures, ...deps }) {
  const tax = createTaxService();
  const breakup = createTaxBreakup({ env, procedures, simulate: tax.simulate });
  table({ ...tax, ...breakup }).mount(app, deps);
}

function taxOpenApi() {
  return { paths: table({}).openapi(), schemas: SCHEMAS };
}

module.exports = { mountTax, taxOpenApi, BASE };
