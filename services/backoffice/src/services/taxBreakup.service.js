'use strict';
// The tax of one ticket from the active TaxProvider (D75, D86): the client's procedure when
// TAX_PROCEDURE is set, else the frozen in-house engine, which never answers in production.
// Read-only: staff use it to check the connected procedure before shows are priced with it.
const { withTransaction, withTenant, getModels, inCinemaScope } = require('@cbp/db');
const { invalid, UnprocessableError, CODES } = require('@cbp/common/errors');
const { createTaxProvider, TaxError } = require('@cbp/tax');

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
      const refs = [
        ['cinemaId', 'Cinema'],
        ['movieId', 'Movie'],
      ];
      const details = [];
      // A few fixed lookups, one after the other: a transaction runs one query at a time (A32).
      for (const [key, model] of refs) {
        const inScope = key !== 'cinemaId' || inCinemaScope(ctx, input.cinemaId);
        const row =
          inScope &&
          (await m[model].findOne({ where: withTenant(ctx, { Id: input[key] }), attributes: ['Id'] }));
        if (!row) details.push({ path: `body.${key}`, message: 'does not exist', type: 'ref.invalid' });
      }
      if (
        input.languageId &&
        !(await m.Language.findOne({ where: { Id: input.languageId }, attributes: ['Id'] }))
      )
        details.push({ path: 'body.languageId', message: 'does not exist', type: 'ref.invalid' });
      if (details.length) throw invalid(details);
      try {
        return await provider.breakup(ctx, input);
      } catch (err) {
        if (err instanceof TaxError)
          throw new UnprocessableError(CODES.UNPROCESSABLE, err.message, { reason: err.code });
        throw err;
      }
    });
  }

  return { breakup };
}

module.exports = { createTaxBreakup };
