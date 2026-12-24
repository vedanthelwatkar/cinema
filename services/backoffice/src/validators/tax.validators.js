'use strict';
// Tax policies, show tax rules and the simulator (docs/tax-engine.md → Admin features). Shapes
// only; rules that depend on the policy's scope or on other rows (slab gaps, LBET completeness,
// overlapping periods, refs active) live in tax.service.js.
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const {
  TAX_SCOPES,
  TAX_DATE_BASIS,
  TAX_ROUNDING,
  TAX_COMPONENT_TYPES,
  TAX_AMOUNT_BASIS,
  LBET_RATE_MODES,
  LBET_METHODS,
  FILM_TYPES,
  TAX_DISPLAY_STATUS,
} = require('@cbp/common/constants');
const f = require('../masters/fields');

const params = { id: f.id().required() };

// Published versions are immutable and each next one must start later, so a far-future start
// (2099) would block every later version of that scope or cinema. Two years covers any budget
// or notified change announced in advance (A19, D48).
// A6.8: the one sort allow-list per resource; tax.service imports these.
const POLICY_SORT = Object.freeze({
  effectiveFrom: 'EffectiveFromUtc',
  version: 'Version',
  name: 'Name',
  id: 'Id',
});
const RULE_SORT = Object.freeze({ effectiveFrom: 'EffectiveFromUtc', id: 'Id' });
const MAX_DAYS_AHEAD = 731;
const effectiveFrom = () =>
  f
    .utc()
    .custom((v, h) =>
      new Date(v).getTime() > Date.now() + MAX_DAYS_AHEAD * 86400000 ? h.error('date.max') : v,
    )
    .messages({ 'date.max': `{{#label}} must be at most ${MAX_DAYS_AHEAD} days ahead` });
const valid = (o) => Joi.string().valid(...Object.values(o));
// Ticket prices and fixed charges: whole paise, up to ₹1,00,000 (BIGINT in the database).
const { paise } = f;
const bp = () => Joi.number().integer().min(0).max(10000);

// Intra-state GST splits evenly; each half is capped at 20% (the highest GST rate is 40%).
const gstHalf = () => Joi.number().integer().min(0).max(2000);
const slab = Joi.object({
  fromPaise: paise().required(),
  // inclusive range, so a one-price slab has toPaise = fromPaise (DB CK_TaxPolicyGstSlab_Range; A18)
  toPaise: paise().min(Joi.ref('fromPaise')).allow(null).default(null),
  cgstBp: gstHalf().required(),
  sgstBp: gstHalf().required(),
}).assert('.sgstBp', Joi.ref('cgstBp'), 'equal to cgstBp (intra-state GST splits evenly)');
const component = Joi.object({
  componentType: valid(TAX_COMPONENT_TYPES).required(),
  amountPaise: paise().required(),
  amountBasis: valid(TAX_AMOUNT_BASIS).required(),
  languageId: f.id().allow(null).default(null),
});
const lbet = Joi.object({
  enabled: Joi.boolean().default(false),
  rateMode: valid(LBET_RATE_MODES).allow(null).default(null),
  fixedRateBp: bp().allow(null).default(null),
  method: valid(LBET_METHODS).allow(null).default(null),
  deductCgst: Joi.boolean().default(false),
  deductSgst: Joi.boolean().default(false),
  deductServiceCharge: Joi.boolean().default(false),
  deductTmc: Joi.boolean().default(false),
  deductCess: Joi.boolean().default(false),
  rates: Joi.array()
    .items(Joi.object({ filmType: valid(FILM_TYPES).required(), rateBp: bp().required() }))
    .max(Object.keys(FILM_TYPES).length)
    .unique('filmType')
    .default([]),
});

/** The editable content of a draft (scope and state are fixed when the draft is created). */
const content = {
  name: f.name(150).required(),
  effectiveFromUtc: effectiveFrom().required(),
  dateBasis: valid(TAX_DATE_BASIS).default(TAX_DATE_BASIS.SHOW),
  roundingMode: valid(TAX_ROUNDING).default(TAX_ROUNDING.HALF_UP),
  description: f.text(500).allow(null).empty('').default(null),
  slabs: Joi.array().items(slab).max(50).unique('fromPaise').default([]),
  components: Joi.array()
    .items(component)
    .max(30)
    .unique((a, b) => a.componentType === b.componentType && a.languageId === b.languageId)
    .default([]),
  lbet: lbet.default(), // built from the keys' own defaults (LBET off)
};

const policies = {
  list: {
    query: {
      scope: valid(TAX_SCOPES),
      stateId: f.id(),
      status: Joi.string().valid(...Object.values(TAX_DISPLAY_STATUS)),
      ...listQuery(POLICY_SORT, '-effectiveFrom'),
    },
  },
  get: { params },
  create: {
    body: {
      scope: valid(TAX_SCOPES).required(),
      stateId: Joi.when('scope', {
        is: TAX_SCOPES.STATE,
        then: f.id().required(),
        otherwise: Joi.valid(null).default(null),
      }),
      ...content,
    },
  },
  update: { params, body: { rowVersion: f.rowVersion(), ...content } },
  copy: { params, body: { name: f.name(150) } },
  publish: { params, body: { rowVersion: f.rowVersion() } },
  discard: { params, query: { rowVersion: f.rowVersion() } },
};

const showTaxRules = {
  list: {
    query: {
      cinemaId: f.id(),
      ...listQuery(RULE_SORT, '-effectiveFrom'),
    },
  },
  create: {
    body: {
      cinemaId: f.id().required(),
      amountPaise: paise(100000000).required(),
      effectiveFromUtc: effectiveFrom().required(),
      remarks: f.text(300).allow(null).empty('').default(null),
    },
  },
};

const simulate = {
  body: Joi.object({
    cinemaId: f.id().required(),
    movieId: f.id(),
    filmType: valid(FILM_TYPES),
    languageId: f.id().allow(null).default(null),
    sellingPricePaise: paise().required(),
    showAtUtc: f.utc().required(),
    saleAtUtc: f.utc(),
    draftPolicyId: f.id().description('test this draft in place of the published policy of its scope'),
  })
    .oxor('movieId', 'filmType')
    .messages({ 'object.oxor': 'Choose a film or a film type, not both.' }),
};

// The active TaxProvider's breakup (D86): the tax a real ticket would carry.
const breakup = {
  body: {
    cinemaId: f.id().required(),
    movieId: f.id().required(),
    languageId: f.id().allow(null).default(null),
    sellingPricePaise: paise().required(),
    showAtUtc: f.utc().required(),
    saleAtUtc: f.utc(),
  },
};

module.exports = {
  POLICY_SORT,
  RULE_SORT,
  MAX_DAYS_AHEAD,
  policies,
  showTaxRules,
  simulate,
  breakup,
};
