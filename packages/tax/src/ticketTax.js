'use strict';
// The tax of a ticket for one show (D75, D104): the only place that knows what the client's procedure
// asks beyond the price. `showFacts` reads those facts once per show; `breakup` then taxes each price with
// one procedure call. Both run on the caller's open transaction and only read.
//
// This module reads the database, so it has its own entry, @cbp/tax/ticket: the calculator in @cbp/tax stays
// pure. It knows no HTTP: a problem is a TaxError, and wrong inputs are code TAX_INPUT_INVALID with
// details.fields = [{ field, problem }]. The caller maps them.
const { withTenant, getModels, getSequelize, QueryTypes, inCinemaScope, Op } = require('@cbp/db');
const { businessDate } = require('@cbp/common/time');
const { logger } = require('@cbp/common/logger');
const { createTaxProvider } = require('./provider');
const { TaxError } = require('./errors');

const INPUT_INVALID = 'TAX_INPUT_INVALID';
/** What is wrong with an input field. */
const PROBLEMS = Object.freeze({
  NOT_FOUND: 'NOT_FOUND',
  NOT_OF_FILM: 'NOT_OF_FILM', // the language exists, or not, but is not one of the film's
  NO_LANGUAGE: 'NO_LANGUAGE', // none given and the film has none recorded
  SEVERAL_LANGUAGES: 'SEVERAL_LANGUAGES', // none given and the film has more than one
});

// Everything but the rebate, whose date may first have to be worked out. One row, whatever is missing. The language
// is the one given if it is the film's, else the film's only one.
const FACTS_SQL = `SELECT c.Id AS CinemaId, c.StateId, c.BusinessDayStartHour, s.GSTStateCode AS GstStateCode, z.TimeZoneCode AS IanaName,
       f.Id AS MovieId, l.Languages, l.LanguageId, g.Code AS LanguageCode
  FROM (SELECT 1 AS One) x
  LEFT JOIN dbo.Cinema c ON c.TenantId = $tenantId AND c.Id = $cinemaId
  LEFT JOIN Master.State s ON s.StateId = c.StateId
  LEFT JOIN Master.TimeZone z ON z.TimeZoneId = c.TimeZoneId
  LEFT JOIN dbo.Movie f ON f.TenantId = $tenantId AND f.Id = $movieId
 OUTER APPLY (SELECT COUNT(*) AS Languages, MIN(ml.LanguageId) AS LanguageId FROM dbo.MovieLanguage ml
               WHERE ml.TenantId = $tenantId AND ml.MovieId = f.Id AND ($languageId IS NULL OR ml.LanguageId = $languageId)) l
  LEFT JOIN dbo.Language g ON g.Id = l.LanguageId;`;

function languageProblem(languages, languageId) {
  if (languages === 1) return null;
  if (languageId) return PROBLEMS.NOT_OF_FILM;
  return languages ? PROBLEMS.SEVERAL_LANGUAGES : PROBLEMS.NO_LANGUAGE;
}

/** Whether the film has a rebate in the state on that date; both kinds of row count (Q54). */
async function hasRebate(ctx, movieId, stateId, date) {
  const row = await getModels().MovieRebate.findOne({
    where: withTenant(ctx, {
      MovieId: movieId,
      StateId: stateId,
      FromDate: { [Op.lte]: date },
      [Op.or]: [{ ToDate: null }, { ToDate: { [Op.gte]: date } }],
    }),
    attributes: ['Id'],
  });
  return Boolean(row);
}

/** @param {{ hasTax: boolean, taxBreakup: Function }} procedures createClientProcedures(env) (@cbp/db) */
function createTicketTax(procedures) {
  const provider = createTaxProvider({
    procedure: procedures.hasTax ? (ctx, input) => procedures.taxBreakup(ctx, input) : null,
  });

  /**
   * What the tax of every ticket of a show depends on, besides its price.
   * @param {object} ctx a cinema outside ctx.cinemaIds counts as not found
   * @param {{ cinemaId: number, movieId: number, languageId?: number|null, businessDate?: string,
   *   showAtUtc?: string|Date }} show a saved show gives its own business date; without one it follows from showAtUtc
   * @returns {Promise<Readonly<{ cinemaId: number, movieId: number, languageId: number, languageCode: string,
   *   gstStateCode: string, showDate: string, rebateApplicable: boolean }>>}
   */
  async function showFacts(ctx, show) {
    const { cinemaId, movieId } = show;
    const languageId = show.languageId || null;
    const [row] = await getSequelize().query(FACTS_SQL, {
      bind: {
        tenantId: ctx.tenantId,
        cinemaId: inCinemaScope(ctx, cinemaId) ? cinemaId : null,
        movieId,
        languageId,
      },
      type: QueryTypes.SELECT,
    });
    const language = row.MovieId ? languageProblem(row.Languages, languageId) : null;
    const fields = [
      ...(row.CinemaId ? [] : [{ field: 'cinemaId', problem: PROBLEMS.NOT_FOUND }]),
      ...(row.MovieId ? [] : [{ field: 'movieId', problem: PROBLEMS.NOT_FOUND }]),
      ...(language ? [{ field: 'languageId', problem: language }] : []),
    ];
    if (fields.length) throw new TaxError(INPUT_INVALID, 'The show cannot be taxed as given', { fields });
    provider.assertConnected();
    if (!row.GstStateCode)
      throw new TaxError('TAX_STATE_CODE_MISSING', "The cinema's state has no GST state code");
    // The cinema's business date: a 01:30 show still belongs to the day before.
    const showDate =
      show.businessDate ?? businessDate(new Date(show.showAtUtc), row.IanaName, row.BusinessDayStartHour);
    return Object.freeze({
      cinemaId,
      movieId,
      languageId: row.LanguageId,
      languageCode: row.LanguageCode,
      gstStateCode: row.GstStateCode,
      showDate,
      rebateApplicable: await hasRebate(ctx, movieId, row.StateId, showDate),
    });
  }

  /**
   * The tax breakup of one ticket (provider.js has its shape). TaxError when the ticket can't be taxed.
   * @param {object} ctx
   * @param {Awaited<ReturnType<typeof showFacts>>} facts
   * @param {number} sellingPricePaise
   */
  async function breakup(ctx, facts, sellingPricePaise) {
    const { gstStateCode, languageCode, rebateApplicable, cinemaId } = facts;
    const where = { requestId: ctx.requestId, tenantId: ctx.tenantId, cinemaId, sellingPricePaise };
    try {
      const out = await provider.breakup(ctx, {
        gstStateCode,
        languageCode,
        rebateApplicable,
        sellingPricePaise,
      });
      if (out.roundingPaise)
        logger.info('tax parts rounded onto the net ticket price', {
          ...where,
          roundingPaise: out.roundingPaise,
        });
      return out;
    } catch (err) {
      // A wrong rate row would otherwise show only as a refused request.
      if (err instanceof TaxError && err.code === 'BAD_TAX_RESULT')
        logger.warn('tax procedure result refused', { ...where, reason: err.message });
      throw err;
    }
  }

  return { showFacts, breakup };
}

module.exports = { createTicketTax, TaxError, INPUT_INVALID, PROBLEMS };
