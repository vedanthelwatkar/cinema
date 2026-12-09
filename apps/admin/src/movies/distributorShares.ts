// Distributor periods in the admin: weekly shares are typed as "week=percent" pairs
// (e.g. "1=50, 2=42.5"; week 0 = one flat rate) and sent as basis points. Only a format
// conversion: the server validates weeks, ranges and overlapping periods.
import type { MovieDistributors, ReplaceMovieDistributorsBodyItemsItem } from '../api/generated/backoffice';
import type { FieldDef } from '../masters/fields';
import { refs } from '../masters/resources';
import type { TabData } from '../masters/TabListEditor';

export const DISTRIBUTOR_FIELDS: FieldDef[] = [
  {
    name: 'distributorId',
    label: 'Distributor',
    kind: 'ref',
    ref: refs.distributor,
    required: true,
    span: 5,
  },
  {
    name: 'filmTerritoryId',
    label: 'Film territory',
    kind: 'ref',
    ref: refs.filmTerritory,
    required: true,
    span: 4,
  },
  { name: 'fromDate', label: 'From', kind: 'date', required: true, span: 3 },
  { name: 'toDate', label: 'To (empty = open)', kind: 'date', span: 3 },
  {
    name: 'shares',
    label: 'Share % by week',
    kind: 'text',
    required: true,
    span: 6,
    placeholder: '1=50, 2=42.5',
    help: 'week=percent; week 0 = flat',
    validate: sharesProblem,
  },
];

// One entry: week 0–99, percent with up to two decimals (format only; the server checks ranges).
const ENTRY = /^(\d{1,2})\s*=\s*(\d{1,3})(?:\.(\d{1,2}))?$/;

const entries = (text: string) =>
  text
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

/** Field message for text that isn't a list of "week=percent" entries, else null (A83). */
export function sharesProblem(text: unknown): string | null {
  const list = entries(String(text ?? ''));
  if (!list.length) return 'Enter at least one week=percent entry';
  const bad = list.find((e) => !ENTRY.test(e));
  return bad ? `"${bad}" is not week=percent (e.g. 1=50 or 2=42.5)` : null;
}

/**
 * "1=50, 2=42.5" → [{weekNo 1, shareBp 5000}, …]. Basis points come from the digits, not from
 * a float multiply, so 50.05 is exactly 5005. Call after sharesProblem() passed.
 */
export function parseShares(text: string): { weekNo: number; shareBp: number }[] {
  return entries(text).map((e) => {
    const m = ENTRY.exec(e);
    if (!m) throw new Error(`Invalid share entry: ${e}`);
    const [, week, whole, frac = ''] = m;
    return { weekNo: Number(week), shareBp: Number(whole) * 100 + Number(frac.padEnd(2, '0')) };
  });
}

export const formatShares = (shares: { weekNo: number; shareBp: number }[]): string =>
  shares.map((s) => `${s.weekNo}=${s.shareBp / 100}`).join(', ');

export function fromDistributorRows(d: MovieDistributors): TabData<ReplaceMovieDistributorsBodyItemsItem> {
  return {
    rowVersion: d.rowVersion,
    // The form edits shares as text ("1=50, 2=45"); toDistributorItems parses it back on save.
    items: d.items.map((i) => ({
      ...i,
      shares: formatShares(i.shares),
    })) as unknown as ReplaceMovieDistributorsBodyItemsItem[],
  };
}

export function toDistributorItems(
  items: Record<string, unknown>[],
): ReplaceMovieDistributorsBodyItemsItem[] {
  return items.map((i) => ({
    distributorId: i.distributorId as number,
    filmTerritoryId: i.filmTerritoryId as number,
    fromDate: String(i.fromDate),
    toDate: i.toDate ? String(i.toDate) : null,
    shares: parseShares(String(i.shares ?? '')),
  }));
}
