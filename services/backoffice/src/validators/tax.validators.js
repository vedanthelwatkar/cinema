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
} = require('@cbp/common/constants');
const f = require('../masters/fields');

const params = { id: f.id().required() };
const valid = (o) => Joi.string().valid(...Object.values(o));
// Ticket prices and fixed charges: whole paise, up to ₹1,00,000 (BIGINT in the database).
const paise = (max = 10000000) => Joi.number().integer().min(0).max(max);
const bp = () => Joi.number().integer().min(0).max(10000);

// Intra-state GST splits evenly; each half is capped at 20% (the highest GST rate is 40%).
const gstHalf = () => Joi.number().integer().min(0).max(2000);
const slab = Joi.object({
  fromPaise: paise().required(),
  toPaise: paise().allow(null).default(null),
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
  effectiveFromUtc: f.utc().required(),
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
      status: Joi.string().valid('DRAFT', 'SCHEDULED', 'ACTIVE', 'EXPIRED'),
      ...listQuery(
        { effectiveFrom: 'EffectiveFromUtc', version: 'Version', name: 'Name', id: 'Id' },
        '-effectiveFrom',
      ),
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
      ...listQuery({ effectiveFrom: 'EffectiveFromUtc', id: 'Id' }, '-effectiveFrom'),
    },
  },
  create: {
    body: {
      cinemaId: f.id().required(),
      amountPaise: paise(100000000).required(),
      effectiveFromUtc: f.utc().required(),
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
  }).oxor('movieId', 'filmType'),
};

module.exports = { policies, showTaxRules, simulate };
