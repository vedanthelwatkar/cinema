'use strict';
// TaxProvider seam (D75, D86, D104): the one way to get the tax breakup of a ticket. Pure: the caller
// passes in the two sources. The client's procedure wins when configured. The frozen in-house
// engine answers in development and tests only; production without a procedure has no provider,
// so a real ticket is never taxed by the stand-in.
//
// A breakup is { provider, sellingPricePaise, components: [{ code, amountPaise }], netTicketPaise,
// roundingPaise, rebatePaise, receivablePaise } whose components and net add up to the selling price
// exactly, whoever computed it.
const { TaxError } = require('./errors');

const PROVIDERS = Object.freeze({ PROCEDURE: 'PROCEDURE', IN_HOUSE: 'IN_HOUSE', NONE: 'NONE' });
const NET = 'NET';
const CODE = /^[A-Z][A-Z0-9_]{0,29}$/;

/**
 * The procedure rounds every part on its own, so the parts can miss the price by a paisa or two. Each
 * part is off by at most half a paisa, so n parts by at most n / 2, whole paise. Only parts above zero are
 * counted: a tax that isn't charged adds no error. One rounded down to zero does add a little, so a ticket
 * of a few paise can be refused though its parts are right, which is harmless. The difference goes on NET
 * (`roundingPaise`); more than allowed means the parts are wrong, and the ticket is refused.
 */
function fromProcedure(result, sellingPricePaise) {
  const bad = (message) => new TaxError('BAD_TAX_RESULT', `The tax procedure ${message}`);
  const amount = (value, what) => {
    if (!Number.isSafeInteger(value) || value < 0) throw bad(`returned an invalid amount for ${what}`);
    return value;
  };
  const { grossPaise, parts, rebatePaise, receivablePaise } = result;
  if (grossPaise !== sellingPricePaise) throw bad('answered for another price');
  const seen = new Set();
  let total = 0;
  let nonZero = 0;
  for (const p of parts) {
    if (!CODE.test(p.code)) throw bad('returned a component without a valid code');
    if (seen.has(p.code)) throw bad(`returned ${p.code} twice`);
    total += amount(p.amountPaise, p.code);
    if (p.amountPaise > 0) nonZero += 1;
    seen.add(p.code);
  }
  if (!seen.has(NET)) throw bad('returned no NET amount');
  const roundingPaise = sellingPricePaise - total;
  const netTicketPaise = parts.find((p) => p.code === NET).amountPaise + roundingPaise;
  if (Math.abs(roundingPaise) > Math.floor(nonZero / 2) || netTicketPaise < 0)
    throw bad('returned parts that do not add up to the selling price');
  amount(rebatePaise, 'the rebate');
  if (amount(receivablePaise, 'the receivable amount') !== sellingPricePaise - rebatePaise)
    throw bad('returned a receivable amount that is not the price less the rebate');
  return {
    components: parts.filter((p) => p.code !== NET).map(({ code, amountPaise }) => ({ code, amountPaise })),
    netTicketPaise,
    roundingPaise,
    rebatePaise,
    receivablePaise,
  };
}

/** The in-house calculator's result in the provider's shape. It knows no rebates. */
function fromInHouse(b) {
  return {
    components: [
      { code: 'CGST', amountPaise: b.gst.cgstPaise },
      { code: 'SGST', amountPaise: b.gst.sgstPaise },
      ...b.components.map((c) => ({ code: c.type, amountPaise: c.netPaise })),
      ...(b.lbet.applied ? [{ code: 'LBET', amountPaise: b.lbet.amountPaise }] : []),
    ],
    netTicketPaise: b.netTicketPaise,
    roundingPaise: 0,
    rebatePaise: null,
    receivablePaise: null,
  };
}

/**
 * @param {{ procedure?: ((ctx: object, input: object) => Promise<object>) | null,
 *   inHouse?: ((ctx: object, input: object) => Promise<object>) | null }} sources
 *   `procedure` = clientProcedures.taxBreakup (@cbp/db)
 */
function createTaxProvider({ procedure = null, inHouse = null }) {
  const kind = procedure ? PROVIDERS.PROCEDURE : inHouse ? PROVIDERS.IN_HOUSE : PROVIDERS.NONE;
  /** The procedure's refusal of this ticket (no rate, price too low) as a TaxError; faults pass through. */
  async function callProcedure(ctx, input) {
    try {
      return await procedure(ctx, input);
    } catch (err) {
      if (err.taxRefusal) throw new TaxError(err.taxRefusal, err.message);
      throw err;
    }
  }
  async function breakup(ctx, input) {
    if (kind === PROVIDERS.NONE)
      throw new TaxError('TAX_NOT_CONFIGURED', 'The tax procedure is not connected');
    const parts = procedure
      ? fromProcedure(await callProcedure(ctx, input), input.sellingPricePaise)
      : fromInHouse(await inHouse(ctx, input));
    return { provider: kind, sellingPricePaise: input.sellingPricePaise, ...parts };
  }
  return { kind, breakup };
}

module.exports = { createTaxProvider, PROVIDERS };
