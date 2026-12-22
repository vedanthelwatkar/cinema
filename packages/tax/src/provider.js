'use strict';
// TaxProvider seam (D75, D86): the one way to get the tax breakup of a ticket. Pure: the caller
// passes in the two sources. The client's procedure wins when configured. The frozen in-house
// engine answers in development and tests only; production without a procedure has no provider,
// so a real ticket is never taxed by the stand-in.
//
// A breakup is { provider, sellingPricePaise, components: [{ code, amountPaise }], netTicketPaise }
// whose parts add up to the selling price exactly, whoever computed it.
const { TaxError } = require('./errors');

const PROVIDERS = Object.freeze({ PROCEDURE: 'PROCEDURE', IN_HOUSE: 'IN_HOUSE', NONE: 'NONE' });
const NET = 'NET';
const CODE = /^[A-Z][A-Z0-9_]{0,29}$/;

function fromProcedure(rows, sellingPricePaise) {
  const bad = (message) => new TaxError('BAD_TAX_RESULT', `The tax procedure ${message}`);
  const seen = new Set();
  let total = 0;
  for (const r of rows) {
    if (!CODE.test(r.code)) throw bad('returned a component without a valid code');
    if (seen.has(r.code)) throw bad(`returned ${r.code} twice`);
    if (!Number.isSafeInteger(r.amountPaise) || r.amountPaise < 0)
      throw bad(`returned an invalid amount for ${r.code}`);
    seen.add(r.code);
    total += r.amountPaise;
  }
  if (!seen.has(NET)) throw bad('returned no NET row');
  if (total !== sellingPricePaise) throw bad('returned parts that do not add up to the selling price');
  return {
    components: rows.filter((r) => r.code !== NET).map(({ code, amountPaise }) => ({ code, amountPaise })),
    netTicketPaise: rows.find((r) => r.code === NET).amountPaise,
  };
}

/** The in-house calculator's result in the provider's shape. */
function fromInHouse(b) {
  return {
    components: [
      { code: 'CGST', amountPaise: b.gst.cgstPaise },
      { code: 'SGST', amountPaise: b.gst.sgstPaise },
      ...b.components.map((c) => ({ code: c.type, amountPaise: c.netPaise })),
      ...(b.lbet.applied ? [{ code: 'LBET', amountPaise: b.lbet.amountPaise }] : []),
    ],
    netTicketPaise: b.netTicketPaise,
  };
}

/**
 * @param {{ procedure?: ((ctx: object, input: object) => Promise<{ code: string, amountPaise: number }[]>) | null,
 *   inHouse?: ((ctx: object, input: object) => Promise<object>) | null }} sources
 */
function createTaxProvider({ procedure = null, inHouse = null }) {
  const kind = procedure ? PROVIDERS.PROCEDURE : inHouse ? PROVIDERS.IN_HOUSE : PROVIDERS.NONE;
  async function breakup(ctx, input) {
    if (kind === PROVIDERS.NONE)
      throw new TaxError('TAX_NOT_CONFIGURED', 'The tax procedure is not connected');
    const parts = procedure
      ? fromProcedure(await procedure(ctx, input), input.sellingPricePaise)
      : fromInHouse(await inHouse(ctx, input));
    return { provider: kind, sellingPricePaise: input.sellingPricePaise, ...parts };
  }
  return { kind, breakup };
}

module.exports = { createTaxProvider, PROVIDERS };
