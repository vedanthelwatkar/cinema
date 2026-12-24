// Money is integer paise everywhere (API, form values, state). Rupees exist only as text on screen,
// and both directions work on digits, never on fractions.

/** Indian digit grouping of a whole number: 1234567 → "12,34,567" (lakh, crore). */
function groupIndian(n: number): string {
  const d = String(n);
  if (d.length <= 3) return d;
  const head = d.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${head},${d.slice(-3)}`;
}

function split(paise: number): { sign: string; rupees: number; rest: string } {
  const a = Math.abs(paise);
  const rest = a % 100;
  return { sign: paise < 0 ? '-' : '', rupees: (a - rest) / 100, rest: String(rest).padStart(2, '0') };
}

/** 12345 → "₹123.45", 12345678901 → "₹12,34,56,789.01"; nothing for a missing amount. */
export function formatMoney(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return '';
  const { sign, rupees, rest } = split(paise);
  return `${sign}₹${groupIndian(rupees)}.${rest}`;
}

/** 12345 → "123.45", the text of an amount box. */
export function paiseToText(paise: number): string {
  const { sign, rupees, rest } = split(paise);
  return `${sign}${String(rupees)}.${rest}`;
}

/** "123.45" → 12345; null when empty or not an amount with at most two decimals. */
export function toPaise(text: string | null | undefined): number | null {
  const m = /^(-?)(\d+)(?:\.(\d{0,2}))?$/.exec(text?.trim() ?? '');
  if (!m) return null;
  const paise = Number(m[2]! + (m[3] ?? '').padEnd(2, '0'));
  return m[1] && paise !== 0 ? -paise : paise;
}
