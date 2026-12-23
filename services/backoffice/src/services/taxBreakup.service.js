'use strict';
// The tax of one ticket from the active TaxProvider (D75, D86, D104): the client's procedure when
// TAX_PROCEDURE is set, else the frozen in-house engine, which never answers in production.
// Read-only: staff use it to check the connected procedure before shows are priced with it.
const { withTransaction, withTenant, getModels, inCinemaScope, Op } = require('@cbp/db');
const { invalid, UnprocessableError, CODES } = require('@cbp/common/errors');
const { businessDate } = require('@cbp/common/time');
const { logger } = require('@cbp/common/logger');
const { createTaxProvider, TaxError } = require('@cbp/tax');

const missing = (key) => ({ path: `body.${key}`, message: 'does not exist', type: 'ref.invalid' });

/** Which language the ticket is taxed in: the one given (already checked), else the film's only one. */
async function languageCode(ctx, input) {
  const m = getModels();
  let id = input.languageId;
  if (!id) {
    const links = await m.MovieLanguage.findAll({
      where: withTenant(ctx, { MovieId: input.movieId }),
      attributes: ['LanguageId'],
      limit: 2,
    });
    if (links.length !== 1)
      throw invalid([
        {
          path: 'body.languageId',
          message: links.length ? 'is required: the film has several languages' : 'is required',
          type: 'any.required',
        },
      ]);
    id = links[0].LanguageId;
  }
  return (await m.Language.findOne({ where: { Id: id }, attributes: ['Id', 'Code'] })).Code;
}

/**
 * What the client's procedure asks beyond the price: the state's GST code, the language, and whether the
 * film has a rebate there on the show's date (the cinema's business date, so a 01:30 show is still the day
 * before). Both kinds of rebate row count: the procedure knows only yes or no (Q54).
 */
async function procedureFacts(ctx, input, cinema) {
  const m = getModels();
  const state = await m.State.findOne({ where: { Id: cinema.StateId }, attributes: ['Id', 'GstStateCode'] });
  if (!state?.GstStateCode)
    throw new TaxError('TAX_STATE_CODE_MISSING', "The cinema's state has no GST state code");
  const zone = await m.TimeZone.findOne({
    where: { Id: cinema.TimeZoneId },
    attributes: ['Id', 'IanaName'],
  });
  const showDate = businessDate(new Date(input.showAtUtc), zone.IanaName, cinema.BusinessDayStartHour);
  const rebate = await m.MovieRebate.findOne({
    where: withTenant(ctx, {
      MovieId: input.movieId,
      StateId: cinema.StateId,
      FromDate: { [Op.lte]: showDate },
      [Op.or]: [{ ToDate: null }, { ToDate: { [Op.gte]: showDate } }],
    }),
    attributes: ['Id'],
  });
  return {
    gstStateCode: state.GstStateCode,
    languageCode: await languageCode(ctx, input),
    rebateApplicable: Boolean(rebate),
  };
}

/**
 * @param {{ env: { NODE_ENV: string }, procedures: { hasTax: boolean, taxBreakup: Function },
 *   simulate: (ctx: object, input: object) => Promise<object> }} deps
 */
function createTaxBreakup({ env, procedures, simulate }) {
  const provider = createTaxProvider({
    procedure: procedures.hasTax ? (ctx, input) => procedures.taxBreakup(ctx, input) : null,
    inHouse: env.NODE_ENV === 'production' ? null : simulate,
  });

  function breakup(ctx, input) {
    return withTransaction(ctx, async () => {
      const m = getModels();
      const details = [];
      // A few fixed lookups, one after the other: a transaction runs one query at a time (A32).
      const cinema =
        inCinemaScope(ctx, input.cinemaId) &&
        (await m.Cinema.findOne({
          where: withTenant(ctx, { Id: input.cinemaId }),
          attributes: ['Id', 'StateId', 'TimeZoneId', 'BusinessDayStartHour'],
        }));
      if (!cinema) details.push(missing('cinemaId'));
      if (!(await m.Movie.findOne({ where: withTenant(ctx, { Id: input.movieId }), attributes: ['Id'] })))
        details.push(missing('movieId'));
      else if (
        input.languageId &&
        !(await m.MovieLanguage.findOne({
          where: withTenant(ctx, { MovieId: input.movieId, LanguageId: input.languageId }),
          attributes: ['LanguageId'],
        }))
      )
        details.push({ ...missing('languageId'), message: 'is not a language of this film' });
      if (details.length) throw invalid(details);
      try {
        const facts = procedures.hasTax ? await procedureFacts(ctx, input, cinema) : {};
        const out = await provider.breakup(ctx, { ...input, ...facts });
        if (out.roundingPaise)
          logger.info('tax parts rounded onto the net ticket price', {
            requestId: ctx.requestId,
            tenantId: ctx.tenantId,
            cinemaId: input.cinemaId,
            sellingPricePaise: out.sellingPricePaise,
            roundingPaise: out.roundingPaise,
          });
        return out;
      } catch (err) {
        // A wrong rate row would otherwise show only as a refused request.
        if (err instanceof TaxError && err.code === 'BAD_TAX_RESULT')
          logger.warn('tax procedure result refused', {
            requestId: ctx.requestId,
            tenantId: ctx.tenantId,
            cinemaId: input.cinemaId,
            sellingPricePaise: input.sellingPricePaise,
            reason: err.message,
          });
        if (err instanceof TaxError)
          throw new UnprocessableError(CODES.UNPROCESSABLE, err.message, { reason: err.code });
        throw err;
      }
    });
  }

  return { breakup };
}

module.exports = { createTaxBreakup };
