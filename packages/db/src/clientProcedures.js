'use strict';
// The one adapter for the client's stored procedures (D74, D86, D104; docs/tax-engine.md → Client
// procedures). The SQL text is fixed: the procedure name comes from the environment
// (TAX_PROCEDURE, REBATE_PROCEDURE; `dbo.` names only, checked at boot) and is itself a bound
// value (EXEC @name), so nothing is ever concatenated. Calls run on the caller's open transaction:
// the RLS session context applies inside the procedure, and a failure rolls everything back.
//
// Tax is the client's dbo.Calculate_Movie_Tax: their parameters, one wide row in rupees. The rebate
// correction is PROVISIONAL until the client answers Q32: its parameters and result are ours.
const { QueryTypes } = require('sequelize');
const state = require('./state');
const { currentTransaction } = require('./context');

const TAX_SQL =
  'EXEC $procedure @StateCode = $stateCode, @MovieLanguage = $movieLanguage, ' +
  '@GrossAmount = $grossAmount, @RebateApplicable = $rebateApplicable;';
const REBATE_SQL = 'EXEC $procedure @TenantId = $tenantId, @MovieId = $movieId, @RequestedBy = $requestedBy;';

/**
 * Primary part of dbo.Language.Code (two or three letters: en, en-IN, eng) → the procedure's language;
 * every other language is OT. A Map, so a code like 'constructor' finds nothing.
 */
const MARATHI = 'MR';
const TAX_LANGUAGES = new Map([
  ['en', 'EN'],
  ['eng', 'EN'],
  ['ta', 'TM'],
  ['tam', 'TM'],
  ['mr', MARATHI],
  ['mar', MARATHI],
]);
const OTHER_LANGUAGE = 'OT';
/** The procedure knows a Marathi rate for this state only; elsewhere MR would drop LBET (Q53). */
const MAHARASHTRA = '27';

/** Result column → our component code. Every one of them is a part of the ticket price. */
const TAX_PARTS = Object.freeze([
  ['CGST', 'CGST'],
  ['SGST', 'SGST'],
  ['SC_Nett', 'SERVICE_CHARGE'],
  ['TMC', 'TMC'],
  ['CESS', 'CESS'],
  ['LBET', 'LBET'],
  ['NetAmount', 'NET'],
]);

/** The procedure's own refusals that depend on the ticket (THROW numbers); any other one is a fault. */
const TAX_REFUSALS = Object.freeze({
  50001: ['PRICE_NOT_TAXABLE', 'The price must be above zero'],
  50004: ['TAX_RATE_NOT_FOUND', 'There is no tax rate for this state and price'],
  50006: ['PRICE_BELOW_CHARGES', 'The price is lower than the fixed taxes of this state'],
  50008: ['PRICE_BELOW_CHARGES', 'The price is too low to carry the taxes of this state'],
});

/** BIGINT arrives as text: whole-number text → number, anything else as it came (then refused). */
const toNumber = (v) => (typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v);

/** Paise → DECIMAL(18,2) text: 15005 → '150.05'. Text only, so no value ever passes through a float. */
function rupeeText(paise) {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new RangeError('paise must be a whole number');
  const digits = String(paise).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/**
 * DECIMAL(18,2) as the driver returns it (a number, or text) → paise, by moving the point in its
 * two-decimal text. NULL, or anything with more decimals, → null, which the tax provider refuses.
 */
function toPaise(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const text = typeof value === 'number' ? value.toFixed(2) : value.trim();
  if (!/^-?\d+\.\d{2}$/.test(text) || (typeof value === 'number' && Number(text) !== value)) return null;
  const paise = Number(text.replace('.', ''));
  return Number.isSafeInteger(paise) ? paise + 0 : null;
}

/** The procedure's language code for a language (dbo.Language.Code) in a state (GST code). */
function taxLanguage(languageCode, gstStateCode) {
  const primary = String(languageCode).trim().toLowerCase().split(/[-_]/)[0];
  const code = TAX_LANGUAGES.get(primary) ?? OTHER_LANGUAGE;
  return code === MARATHI && gstStateCode !== MAHARASHTRA ? OTHER_LANGUAGE : code;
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

    /**
     * The tax of one ticket, every amount in paise and exactly as the procedure rounded it; the tax
     * provider checks them. A refusal of the ticket itself carries `taxRefusal` (a TaxError code).
     * The procedure takes no date: it uses the rates of the day it runs (Q52).
     * @param {object} _ctx
     * @param {{ gstStateCode: string, languageCode: string, sellingPricePaise: number,
     *   rebateApplicable: boolean }} input
     * @returns {Promise<{ grossPaise: number, taxableBasePaise: number, parts: { code: string, amountPaise: number }[],
     *   rebatePaise: number, receivablePaise: number }>}
     */
    async taxBreakup(_ctx, input) {
      let rows;
      try {
        rows = await call(TAX_SQL, env.TAX_PROCEDURE, {
          stateCode: input.gstStateCode,
          movieLanguage: taxLanguage(input.languageCode, input.gstStateCode),
          grossAmount: rupeeText(input.sellingPricePaise),
          rebateApplicable: input.rebateApplicable ? 'Y' : 'N',
        });
      } catch (err) {
        const refusal = TAX_REFUSALS[err.original?.number];
        if (!refusal) throw err;
        const [code, message] = refusal;
        throw Object.assign(new Error(message, { cause: err }), { taxRefusal: code });
      }
      if (rows.length !== 1) throw new Error('Tax procedure must return exactly one row');
      const [row] = rows;
      return {
        grossPaise: toPaise(row.GrossAmount),
        taxableBasePaise: toPaise(row.TaxableBase),
        parts: TAX_PARTS.map(([column, code]) => ({ code, amountPaise: toPaise(row[column]) })),
        rebatePaise: toPaise(row.RebateAmount),
        receivablePaise: toPaise(row.ReceivableAmount),
      };
    },

    /**
     * Recompute every past booking of the movie from its current MovieRebate rows (repeat-safe by
     * contract: a second run changes nothing). Returns how many bookings changed.
     */
    async correctRebates(ctx, movieId) {
      const rows = await call(REBATE_SQL, env.REBATE_PROCEDURE, {
        tenantId: ctx.tenantId,
        movieId,
        requestedBy: ctx.userId,
      });
      if (rows.length !== 1) throw new Error('Rebate procedure must return exactly one row');
      const n = toNumber(rows[0].CorrectedBookings);
      if (!Number.isSafeInteger(n) || n < 0)
        throw new Error('Client procedure returned a bad CorrectedBookings');
      return n;
    },
  };
}

module.exports = { createClientProcedures };
