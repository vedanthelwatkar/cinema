'use strict';
// Movie tab bodies (docs/backoffice.md → Movies). Each tab is a whole list saved against the
// movie's rowVersion. Shape rules live here; rules that need the database (refs active,
// overlapping distributor periods, own-tenant image paths) live in movieTabs.service.js.
const Joi = require('joi');
const { CREDIT_TYPES, MOVIE_MEDIA_TYPES, REBATE_BENEFITS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const params = { id: f.id().required() };
const ids = (min, max = 20) => Joi.array().items(f.id()).min(min).max(max).unique().required();
const list = (item, max) => Joi.array().items(item).max(max).required();

const MAX_STILLS = 20;

const classification = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      languageIds: ids(1),
      genreIds: ids(1),
      movieFormatIds: ids(1),
      soundFormatIds: ids(0),
    },
  },
};

const credit = Joi.object({
  personId: f.id().required(),
  creditType: Joi.string()
    .valid(...Object.values(CREDIT_TYPES))
    .required(),
  characterName: Joi.when('creditType', {
    is: CREDIT_TYPES.ACTOR,
    then: f.name(100).allow(null).empty('').default(null),
    otherwise: Joi.valid(null).empty('').default(null),
  }),
  sortOrder: f.sortOrder().default(0),
});
const credits = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      items: list(credit, 200).unique((a, b) => a.personId === b.personId && a.creditType === b.creditType),
    },
  },
};

/** Video hosts the customer app embeds (A3.8, D49). */
const TRAILER_HOSTS = new Set([
  'www.youtube.com',
  'youtube.com',
  'm.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
  'vimeo.com',
  'player.vimeo.com',
]);
const trailerOk = (v) => {
  const u = new URL(v);
  return TRAILER_HOSTS.has(u.hostname.toLowerCase()) && !u.username && !u.password; // no user-info
};

const share = Joi.object({
  weekNo: Joi.number().integer().min(0).max(52).required(),
  shareBp: Joi.number().integer().min(0).max(10000).required(),
});
const distributorItem = Joi.object({
  distributorId: f.id().required(),
  filmTerritoryId: f.id().required(),
  fromDate: f.isoDate().required(),
  toDate: f.isoDate().allow(null).default(null),
  // Week 0 alone is a flat rate; otherwise weeks 1, 2, … n with no gap, the last applying to
  // every later week (A3.9, D49). Anything else has no defined meaning for settlement.
  shares: Joi.array()
    .items(share)
    .min(1)
    .max(53)
    .unique('weekNo')
    .custom((v, h) => {
      const weeks = v.map((x) => x.weekNo).sort((a, b) => a - b);
      if (weeks[0] === 0) return weeks.length === 1 ? v : h.error('shares.flat');
      return weeks.every((w, i) => w === i + 1) ? v : h.error('shares.weeks');
    }, 'share weeks')
    .messages({
      'shares.flat': '{{#label}}: week 0 is a flat rate and stands alone',
      'shares.weeks': '{{#label}} must cover weeks 1, 2, … with no gap',
    })
    .required(),
})
  .custom((v, h) => (v.toDate && v.toDate < v.fromDate ? h.error('date.order') : v), 'period order')
  .messages({ 'date.order': '"toDate" must be on or after "fromDate"' });
const distributors = {
  get: { params },
  put: { params, body: { rowVersion: f.rowVersion(), items: list(distributorItem, 50) } },
};

const mediaItem = Joi.object({
  mediaType: Joi.string()
    .valid(...Object.values(MOVIE_MEDIA_TYPES))
    .required(),
  filePath: Joi.string().max(200).required(),
  sortOrder: f.sortOrder().default(0),
});
const media = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      // https only: the customer app embeds it (CK_Movie_TrailerUrl enforces it too), and only
      // from a video host it knows how to embed, so a tenant page never frames an arbitrary site.
      trailerUrl: Joi.string()
        .trim()
        .max(500)
        .uri({ scheme: ['https'] })
        .custom((v, h) => (trailerOk(v) ? v : h.error('trailer.host')))
        .messages({ 'trailer.host': `{{#label}} must be a ${[...TRAILER_HOSTS].join(', ')} link` })
        .allow(null)
        .empty('')
        .default(null),
      items: list(mediaItem, MAX_STILLS + 2).unique('filePath'),
    },
  },
};

const salesChannels = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      items: list(
        Joi.object({ salesChannelId: f.id().required(), isAllowed: Joi.boolean().required() }),
        100,
      ).unique('salesChannelId'),
    },
  },
};

const cinemaIntervals = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      items: list(
        Joi.object({
          cinemaId: f.id().required(),
          intervalMinutes: Joi.number().integer().min(0).max(60).required(),
        }),
        500,
      ).unique('cinemaId'),
    },
  },
};

// Censor certificate (G9): one per movie, or null to remove it. The PDF is an upload of entity
// movie-certificate; issuedOn is the date printed on it.
const certificate = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      certificate: Joi.object({
        certificateNumber: f.name(50).required(),
        // not in the future (UTC date + 1 day, so the morning in India is never refused)
        issuedOn: f
          .isoDate()
          .custom((v, h) =>
            v <= new Date(Date.now() + 864e5).toISOString().slice(0, 10) ? v : h.error('date.max'),
          )
          .messages({ 'date.max': "{{#label}} can't be in the future" })
          .allow(null)
          .default(null),
        filePath: Joi.string().max(200).required(),
        fileName: f.name(150).required(), // visible characters only (A3.7)
      })
        .allow(null)
        .required(),
    },
  },
  download: { params },
};

// Rebates (D76, D86): one state and period per row. correctPastBookings has no default: the
// question is asked on every save and an unanswered one is a 400.
const rebateItem = Joi.object({
  stateId: f.id().required(),
  benefitType: Joi.string()
    .valid(...Object.values(REBATE_BENEFITS))
    .required(),
  // A plain number schema refined by the benefit, so the OpenAPI field keeps its type and range.
  rebateBp: Joi.number()
    .integer()
    .min(1)
    .max(10000)
    .allow(null)
    .default(null)
    .description('basis points; required for TAX_REBATE, null for TAX_FREE')
    .when('benefitType', {
      is: REBATE_BENEFITS.TAX_REBATE,
      then: Joi.number().invalid(null).required(),
      otherwise: Joi.valid(null),
    }),
  fromDate: f.isoDate().required(),
  toDate: f.isoDate().allow(null).default(null),
  notificationRef: f.name(100).allow(null).empty('').default(null),
  remarks: f.text(300).allow(null).empty('').default(null),
})
  .custom((v, h) => (v.toDate && v.toDate < v.fromDate ? h.error('date.order') : v), 'period order')
  .messages({ 'date.order': '"toDate" must be on or after "fromDate"' });
const rebates = {
  get: { params },
  put: {
    params,
    body: {
      rowVersion: f.rowVersion(),
      // 100: the audit log keeps 100 rows of a list, and a rebate history must not be cut
      items: list(rebateItem, 100),
      correctPastBookings: Joi.boolean().strict().required(),
    },
  },
};

module.exports = {
  classification,
  credits,
  distributors,
  media,
  salesChannels,
  cinemaIntervals,
  certificate,
  rebates,
  MAX_STILLS,
};
