import type { Option } from '../masters/fields';

/** 'TAX_REBATE' → 'Tax rebate' (display of the API's enum values). */
export const enumLabel = (v: string): string =>
  v
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase());

/** Select options of a generated enum object. */
export const enumOptions = (o: Record<string, string>): Option[] =>
  Object.values(o).map((v) => ({ value: v, label: enumLabel(v) }));
