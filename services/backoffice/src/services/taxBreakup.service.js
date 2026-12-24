'use strict';
// The tax of one ticket from the client's procedure (D75, D104). Staff use it to check the connected
// procedure before shows are priced with it. The rules live in @cbp/tax/ticket, shared with show pricing
// and booking; here its errors become HTTP ones.
const { withTransaction } = require('@cbp/db');
const { invalid, UnprocessableError, CODES } = require('@cbp/common/errors');
const { createTicketTax, TaxError, INPUT_INVALID, PROBLEMS } = require('@cbp/tax/ticket');

const DETAILS = {
  [PROBLEMS.NOT_FOUND]: { message: 'does not exist', type: 'ref.invalid' },
  [PROBLEMS.NOT_OF_FILM]: { message: 'is not a language of this film', type: 'ref.invalid' },
  [PROBLEMS.NO_LANGUAGE]: { message: 'is required', type: 'any.required' },
  [PROBLEMS.SEVERAL_LANGUAGES]: {
    message: 'is required: the film has several languages',
    type: 'any.required',
  },
};

/** Wrong inputs → 400 per field; any other tax refusal → 422 with its code as the reason. */
function toHttpError(err) {
  if (!(err instanceof TaxError)) return err;
  if (err.code === INPUT_INVALID)
    return invalid(err.details.fields.map((f) => ({ path: `body.${f.field}`, ...DETAILS[f.problem] })));
  return new UnprocessableError(CODES.UNPROCESSABLE, err.message, { reason: err.code });
}

/** @param {{ procedures: { hasTax: boolean, taxBreakup: Function } }} deps */
function createTaxBreakup({ procedures }) {
  const ticketTax = createTicketTax(procedures);

  async function breakup(ctx, input) {
    try {
      return await withTransaction(ctx, async () =>
        ticketTax.breakup(ctx, await ticketTax.showFacts(ctx, input), input.sellingPricePaise),
      );
    } catch (err) {
      throw toHttpError(err);
    }
  }

  return { breakup };
}

module.exports = { createTaxBreakup };
