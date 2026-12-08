'use strict';
// Pure tax calculator (docs/tax-engine.md). No database, no clock: callers load the policies
// and pass them in. Money is integer paise, rates are basis points, nothing is a float.
//
// Rounding rule (provisional until the client's worked examples, Q4): every derived amount is
// rounded ONCE to whole paise with the India policy's rounding mode (HALF_UP unless the policy
// says otherwise). CGST takes the rounded half of the GST and SGST the rest, so they differ by at
// most one paisa. The net ticket value is what remains of the selling price after every
// component, so the parts always add back up to the selling price exactly.
const { ROUNDING, assertPaise, mulDiv } = require('@cbp/common/money');
const constants = require('@cbp/common/constants');

const SCOPES = Object.freeze({ INDIA: 'INDIA', STATE: 'STATE' });
const COMPONENT_TYPES = Object.freeze({ SERVICE_CHARGE: 'SERVICE_CHARGE', TMC: 'TMC', CESS: 'CESS' });
const AMOUNT_BASIS = Object.freeze({ NET: 'NET', GROSS: 'GROSS' });
const LBET_RATE_MODES = Object.freeze({ FIXED: 'FIXED', BY_FILM_TYPE: 'BY_FILM_TYPE' });
const LBET_METHODS = Object.freeze({ INCLUSIVE: 'INCLUSIVE', EXCLUSIVE: 'EXCLUSIVE' });
const DATE_BASIS = Object.freeze({ SHOW: 'SHOW', SALE: 'SALE' });
const FILM_TYPES = Object.freeze(Object.values(constants.FILM_TYPES));

class TaxError extends Error {
  /** @param {string} code @param {string} message @param {object} [details] */
  constructor(code, message, details) {
    super(message);
    this.name = 'TaxError';
    this.code = code;
    this.details = details;
  }
}

// ---- policy data checks (also used before publish) ---------------------------------------------

/**
 * Problems with a GST slab table: it must cover [0, ∞) in whole paise with no gap or overlap.
 * Slabs are inclusive at both ends; the last one has toPaise null (no upper limit).
 * @returns {{ type: 'GAP'|'OVERLAP'|'NO_OPEN_END'|'EMPTY'|'BAD_RANGE', fromPaise?: number, toPaise?: number|null, index?: number }[]}
 */
function slabProblems(slabs) {
  if (!slabs || !slabs.length) return [{ type: 'EMPTY' }];
  const sorted = slabs.map((s, index) => ({ ...s, index })).sort((a, b) => a.fromPaise - b.fromPaise);
  const out = [];
  let next = 0; // first paisa not yet covered
  let open = false;
  for (const s of sorted) {
    if (s.toPaise !== null && s.toPaise < s.fromPaise) {
      out.push({ type: 'BAD_RANGE', index: s.index, fromPaise: s.fromPaise, toPaise: s.toPaise });
      continue;
    }
    if (open || s.fromPaise < next)
      out.push({ type: 'OVERLAP', index: s.index, fromPaise: s.fromPaise, toPaise: s.toPaise });
    else if (s.fromPaise > next) out.push({ type: 'GAP', fromPaise: next, toPaise: s.fromPaise - 1 });
    if (s.toPaise === null) open = true;
    else next = Math.max(next, s.toPaise + 1);
  }
  if (!open) out.push({ type: 'NO_OPEN_END', fromPaise: next, toPaise: null });
  return out;
}

/** Problems with an LBET configuration: a rate for the fixed mode, or for every film type. */
function lbetProblems(lbet) {
  if (!lbet || !lbet.enabled) return [];
  const out = [];
  if (!Object.values(LBET_METHODS).includes(lbet.method)) out.push({ type: 'NO_METHOD' });
  if (lbet.rateMode === LBET_RATE_MODES.FIXED) {
    if (!Number.isInteger(lbet.fixedRateBp)) out.push({ type: 'NO_FIXED_RATE' });
  } else if (lbet.rateMode === LBET_RATE_MODES.BY_FILM_TYPE) {
    for (const ft of FILM_TYPES)
      if (!Number.isInteger((lbet.rates || {})[ft]))
        out.push({ type: 'MISSING_FILM_TYPE_RATE', filmType: ft });
  } else out.push({ type: 'NO_RATE_MODE' });
  return out;
}

// ---- policy selection ----------------------------------------------------------------------------

const ms = (d) => (d instanceof Date ? d.getTime() : new Date(d).getTime());
const effectiveAt = (p, t) =>
  ms(p.effectiveFromUtc) <= t &&
  (p.effectiveToUtc === null || p.effectiveToUtc === undefined || t < ms(p.effectiveToUtc));

/**
 * The published policy that applies to a ticket. Each policy is tested at the moment its own
 * `dateBasis` names (SHOW = show start, the default; SALE = sale time; Q5). If more than one
 * matches (only possible across a basis change), the latest effectiveFrom wins.
 * @param {object[]} policies published policies of one scope (and state)
 * @param {{ showAtUtc: Date|string, saleAtUtc: Date|string }} at
 */
function selectPolicy(policies, { showAtUtc, saleAtUtc }) {
  const show = ms(showAtUtc);
  const sale = ms(saleAtUtc ?? showAtUtc);
  const hits = (policies || []).filter((p) => effectiveAt(p, p.dateBasis === DATE_BASIS.SALE ? sale : show));
  hits.sort((a, b) => ms(b.effectiveFromUtc) - ms(a.effectiveFromUtc));
  return hits[0] || null;
}

/** Show tax for a closed show: the rule's amount if at least one ticket was sold, else 0. */
function showTaxAmount(rule, ticketsSold) {
  if (!rule || !(ticketsSold > 0)) return 0;
  return assertPaise(rule.amountPaise, 'show tax');
}

// ---- calculation -----------------------------------------------------------------------------------

function slabFor(slabs, price) {
  return (
    (slabs || []).find((s) => s.fromPaise <= price && (s.toPaise === null || price <= s.toPaise)) || null
  );
}

/** Language-specific row first, else the all-languages row (languageId null), else none. */
function componentFor(components, type, languageId) {
  const rows = (components || []).filter((c) => c.type === type);
  return (
    rows.find((c) => languageId !== null && languageId !== undefined && c.languageId === languageId) ||
    rows.find((c) => c.languageId === null || c.languageId === undefined) ||
    null
  );
}

/**
 * Break a GST-inclusive selling price into its parts.
 * @param {object} input
 * @param {number} input.sellingPricePaise what the customer pays for the seat
 * @param {string} [input.filmType] REGIONAL | HOLLYWOOD | OTHERS (LBET by film type)
 * @param {number|null} [input.languageId] the show's language (language-specific components)
 * @param {{ id?: number, version?: number, rounding?: string, slabs: object[] }} input.india
 * @param {null|{ id?: number, version?: number, components?: object[], lbet?: object }} [input.state]
 */
function calculate({ sellingPricePaise: P, filmType, languageId = null, india, state = null }) {
  assertPaise(P, 'sellingPricePaise');
  if (P < 0) throw new TaxError('BAD_PRICE', 'The selling price cannot be negative.');
  if (!india) throw new TaxError('NO_INDIA_POLICY', 'No India (GST) policy applies.');
  const mode = india.rounding || ROUNDING.HALF_UP;
  const slab = slabFor(india.slabs, P);
  if (!slab) throw new TaxError('NO_GST_SLAB', 'No GST slab covers this price.', { sellingPricePaise: P });
  const g = slab.cgstBp + slab.sgstBp;

  // 1. GST inside the selling price.
  const gst = mulDiv(P, g, 10000 + g, mode);
  const cgst = g === 0 ? 0 : mulDiv(gst, slab.cgstBp, g, mode);
  const sgst = gst - cgst;

  // 2. Fixed components; the other side of NET/GROSS at the ticket's GST rate.
  const components = Object.values(COMPONENT_TYPES).map((type) => {
    const c = state ? componentFor(state.components, type, languageId) : null;
    const amount = c ? assertPaise(c.amountPaise, type) : 0;
    let net;
    let gross;
    if (c && c.basis === AMOUNT_BASIS.GROSS) {
      gross = amount;
      net = mulDiv(amount, 10000, 10000 + g, mode);
    } else {
      net = amount;
      gross = mulDiv(amount, 10000 + g, 10000, mode);
    }
    return {
      type,
      basis: c ? c.basis : AMOUNT_BASIS.NET,
      netPaise: net,
      grossPaise: gross,
      gstPaise: gross - net,
    };
  });
  const byType = Object.fromEntries(components.map((c) => [c.type, c]));

  // 3. LBET on a configurable base.
  let lbet = { applied: false, basePaise: 0, rateBp: 0, amountPaise: 0, method: null };
  const L = state && state.lbet;
  if (L && L.enabled) {
    const problems = lbetProblems(L);
    if (problems.length)
      throw new TaxError('LBET_INCOMPLETE', 'The LBET configuration is incomplete.', { problems });
    let rate;
    if (L.rateMode === LBET_RATE_MODES.FIXED) rate = L.fixedRateBp;
    else {
      if (!FILM_TYPES.includes(filmType))
        throw new TaxError('NO_FILM_TYPE', 'The movie has no film type, needed for LBET.', { filmType });
      rate = L.rates[filmType];
    }
    const d = L.deduct || {};
    const base =
      P -
      (d.cgst ? cgst : 0) -
      (d.sgst ? sgst : 0) -
      (d.serviceCharge ? byType.SERVICE_CHARGE.netPaise : 0) -
      (d.tmc ? byType.TMC.netPaise : 0) -
      (d.cess ? byType.CESS.netPaise : 0);
    if (base < 0)
      throw new TaxError('PRICE_BELOW_CHARGES', 'The LBET base is negative for this price.', { base });
    const amount =
      L.method === LBET_METHODS.INCLUSIVE
        ? mulDiv(base, rate, 10000 + rate, mode)
        : mulDiv(base, rate, 10000, mode);
    lbet = { applied: true, basePaise: base, rateBp: rate, amountPaise: amount, method: L.method };
  }

  // 4. What is left is the net ticket value; parts add up to P by construction.
  const net = P - cgst - sgst - components.reduce((s, c) => s + c.netPaise, 0) - lbet.amountPaise;
  if (net < 0)
    throw new TaxError('PRICE_BELOW_CHARGES', 'The price does not cover its taxes and charges.', {
      sellingPricePaise: P,
      netTicketPaise: net,
    });

  return {
    sellingPricePaise: P,
    rounding: mode,
    gst: { cgstBp: slab.cgstBp, sgstBp: slab.sgstBp, cgstPaise: cgst, sgstPaise: sgst },
    components,
    lbet,
    netTicketPaise: net,
    policies: {
      india: { id: india.id ?? null, version: india.version ?? null },
      state: state ? { id: state.id ?? null, version: state.version ?? null } : null,
    },
  };
}

module.exports = {
  calculate,
  selectPolicy,
  slabProblems,
  lbetProblems,
  showTaxAmount,
  TaxError,
  SCOPES,
  COMPONENT_TYPES,
  AMOUNT_BASIS,
  LBET_RATE_MODES,
  LBET_METHODS,
  DATE_BASIS,
  FILM_TYPES,
  ROUNDING,
};
