'use strict';
// The tax of a ticket for one show (D75, D104): the only place that knows what the client's procedure
// asks beyond the price. `showFacts` reads those facts once per show; `breakup` then taxes each price with
// one procedure call. Both run on the caller's open transaction and only read.
//
// This module reads the database, so it has its own entry, @cbp/tax/ticket: the calculator in @cbp/tax stays
// pure. It knows no HTTP: a problem is a TaxError, and wrong inputs are code TAX_INPUT_INVALID with
// details.fields = [{ field, problem }]. The caller maps them.
const { withTenant, getModels, inCinemaScope, Op } = require('@cbp/db');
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

/** The language the ticket is taxed in: the one given if it is the film's, else the film's only one. */
async function filmLanguage(ctx, { movieId, languageId }) {
  const links = await getModels().MovieLanguage.findAll({
    where: withTenant(ctx, { MovieId: movieId, ...(languageId ? { LanguageId: languageId } : {}) }),
    attributes: ['LanguageId'],
    limit: 2,
  });
  if (links.length === 1) return { id: links[0].LanguageId };
  if (languageId) return { problem: PROBLEMS.NOT_OF_FILM };
  return { problem: links.length ? PROBLEMS.SEVERAL_LANGUAGES : PROBLEMS.NO_LANGUAGE };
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
   * @param {{ cinemaId: number, movieId: number, languageId?: number|null, showAtUtc: string|Date }} show
   * @returns {Promise<Readonly<{ cinemaId: number, movieId: number, languageId: number, languageCode: string,
   *   gstStateCode: string, showDate: string, rebateApplicable: boolean }>>}
   */
  async function showFacts(ctx, show) {
    const m = getModels();
    const { cinemaId, movieId } = show;
    // A few fixed lookups, one after the other: a transaction runs one query at a time (A32).
    const cinema =
      inCinemaScope(ctx, cinemaId) &&
      (await m.Cinema.findOne({
        where: withTenant(ctx, { Id: cinemaId }),
        attributes: ['Id', 'StateId', 'TimeZoneId', 'BusinessDayStartHour'],
      }));
    const movie = await m.Movie.findOne({ where: withTenant(ctx, { Id: movieId }), attributes: ['Id'] });
    const film = movie ? await filmLanguage(ctx, show) : {};
    const fields = [
      ...(cinema ? [] : [{ field: 'cinemaId', problem: PROBLEMS.NOT_FOUND }]),
      ...(movie ? [] : [{ field: 'movieId', problem: PROBLEMS.NOT_FOUND }]),
      ...(film.problem ? [{ field: 'languageId', problem: film.problem }] : []),
    ];
    if (fields.length) throw new TaxError(INPUT_INVALID, 'The show cannot be taxed as given', { fields });
    provider.assertConnected();

    const state = await m.State.findOne({
      where: { Id: cinema.StateId },
      attributes: ['Id', 'GstStateCode'],
    });
    if (!state?.GstStateCode)
      throw new TaxError('TAX_STATE_CODE_MISSING', "The cinema's state has no GST state code");
    const zone = await m.TimeZone.findOne({
      where: { Id: cinema.TimeZoneId },
      attributes: ['Id', 'IanaName'],
    });
    const language = await m.Language.findOne({ where: { Id: film.id }, attributes: ['Id', 'Code'] });
    // The cinema's business date: a 01:30 show still belongs to the day before.
    const showDate = businessDate(new Date(show.showAtUtc), zone.IanaName, cinema.BusinessDayStartHour);
    return Object.freeze({
      cinemaId,
      movieId,
      languageId: film.id,
      languageCode: language.Code,
      gstStateCode: state.GstStateCode,
      showDate,
      rebateApplicable: await hasRebate(ctx, movieId, cinema.StateId, showDate),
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
