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
  },
];

/** "1=50, 2=42.5" → [{weekNo 1, shareBp 5000}, …]; anything unparsable goes to the server as-is to fail there. */
export function parseShares(text: string): { weekNo: number; shareBp: number }[] {
  return text
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [w, pct] = p.split('=').map((x) => x.trim());
      return { weekNo: Number(w), shareBp: Math.round(Number(pct) * 100) };
    });
}

export const formatShares = (shares: { weekNo: number; shareBp: number }[]): string =>
  shares.map((s) => `${s.weekNo}=${s.shareBp / 100}`).join(', ');

export function fromDistributorRows(d: MovieDistributors): TabData<ReplaceMovieDistributorsBodyItemsItem> {
  return {
    rowVersion: d.rowVersion,
    items: d.items.map((i) => ({ ...i, shares: formatShares(i.shares) })) as never,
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
