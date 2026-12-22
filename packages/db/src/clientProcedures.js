'use strict';
// The one adapter for the client's stored procedures (D74, D86; docs/tax-engine.md → Client
// procedures). The SQL text is fixed: the procedure name comes from the environment
// (TAX_PROCEDURE, REBATE_PROCEDURE; `dbo.` names only, checked at boot) and is itself a bound
// value (EXEC @name), so nothing is ever concatenated. Calls run on the caller's open transaction:
// the RLS session context applies inside the procedure, and a failure rolls everything back.
//
// PROVISIONAL until the client answers Q31/Q32: parameter names and result columns below are ours.
const { QueryTypes } = require('sequelize');
const state = require('./state');
const { currentTransaction } = require('./context');

const TAX_SQL =
  'EXEC $procedure @TenantId = $tenantId, @CinemaId = $cinemaId, @MovieId = $movieId, ' +
  '@LanguageId = $languageId, @SellingPricePaise = $sellingPricePaise, @ShowAtUtc = $showAtUtc, ' +
  '@SaleAtUtc = $saleAtUtc;';
const REBATE_SQL = 'EXEC $procedure @TenantId = $tenantId, @MovieId = $movieId, @RequestedBy = $requestedBy;';

/** DATETIME2 text in UTC, without the zone letter. */
const utcText = (d) => new Date(d).toISOString().slice(0, 23);

/** A whole number from a driver value (BIGINT arrives as text); anything else is refused. */
function wholeNumber(value, what) {
  const n = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n)) throw new Error(`Client procedure returned a bad ${what}`);
  return n;
}

/** @param {{ TAX_PROCEDURE?: string, REBATE_PROCEDURE?: string }} env validated config */
function createClientProcedures(env) {
  async function call(sql, procedure, bind) {
    if (!procedure) throw new Error('Client procedure is not configured');
    if (!currentTransaction()) throw new Error('Client procedures run inside withTransaction only');
    return state.sequelize().query(sql, { bind: { procedure, ...bind }, type: QueryTypes.SELECT });
  }

  return {
    hasTax: Boolean(env.TAX_PROCEDURE),
    hasRebate: Boolean(env.REBATE_PROCEDURE),

    /** One row per part of the price: [{ code, amountPaise }]. The caller checks the total. */
    async taxBreakup(ctx, input) {
      const rows = await call(TAX_SQL, env.TAX_PROCEDURE, {
        tenantId: ctx.tenantId,
        cinemaId: input.cinemaId,
        movieId: input.movieId,
        languageId: input.languageId ?? null,
        sellingPricePaise: input.sellingPricePaise,
        showAtUtc: utcText(input.showAtUtc),
        saleAtUtc: utcText(input.saleAtUtc ?? input.showAtUtc),
      });
      return rows.map((r) => ({
        code: String(r.ComponentCode ?? '').trim(),
        amountPaise: wholeNumber(r.AmountPaise, 'AmountPaise'),
      }));
    },

    /** Correct past bookings of a movie from its saved MovieRebate rows; returns how many changed. */
    async correctRebates(ctx, movieId) {
      const rows = await call(REBATE_SQL, env.REBATE_PROCEDURE, {
        tenantId: ctx.tenantId,
        movieId,
        requestedBy: ctx.userId,
      });
      if (rows.length !== 1) throw new Error('Rebate procedure must return exactly one row');
      const n = wholeNumber(rows[0].CorrectedBookings, 'CorrectedBookings');
      if (n < 0) throw new Error('Client procedure returned a bad CorrectedBookings');
      return n;
    },
  };
}

module.exports = { createClientProcedures };
