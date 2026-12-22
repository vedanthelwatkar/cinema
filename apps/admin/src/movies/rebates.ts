// Film rebate rows in the admin: the rate is typed as a percent and sent as basis points. Only a
// format conversion: the server checks ranges, states and overlapping periods.
import type { MovieRebates, ReplaceMovieRebatesBodyItemsItem } from '../api/generated/backoffice';
import type { FieldDef } from '../masters/fields';
import { refs } from '../masters/resources';
import type { TabData } from '../masters/TabListEditor';

const PERCENT = /^(\d{1,3})(?:\.(\d{1,2}))?$/;

/** Field message for text that isn't a percent with up to two decimals, else null. */
export function percentProblem(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return !text || PERCENT.test(text) ? null : 'Enter a percent such as 50 or 12.5';
}

/** "12.5" → 1250, from the digits (no float multiply); blank → null. */
export function percentToBp(value: unknown): number | null {
  const m = PERCENT.exec(String(value ?? '').trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : null;
}

export const REBATE_FIELDS: FieldDef[] = [
  { name: 'stateId', label: 'State', kind: 'ref', ref: refs.state, required: true, span: 4 },
  {
    name: 'benefitType',
    label: 'Benefit',
    kind: 'select',
    required: true,
    options: [
      { value: 'TAX_FREE', label: 'Tax free' },
      { value: 'TAX_REBATE', label: 'Tax rebate' },
    ],
    span: 3,
  },
  {
    name: 'rebateBp',
    label: 'Rebate %',
    kind: 'text',
    placeholder: '50',
    help: 'empty for tax free',
    validate: percentProblem,
    span: 3,
  },
  { name: 'fromDate', label: 'From', kind: 'date', required: true, span: 3 },
  { name: 'toDate', label: 'To (empty = open)', kind: 'date', span: 3 },
  { name: 'notificationRef', label: 'Notification no.', kind: 'text', span: 3 },
  { name: 'remarks', label: 'Remarks', kind: 'text', span: 3 },
];

export function fromRebates(d: MovieRebates): TabData<ReplaceMovieRebatesBodyItemsItem> {
  return {
    rowVersion: d.rowVersion,
    items: d.items.map((i) => ({
      ...i,
      rebateBp: i.rebateBp === null ? null : String(i.rebateBp / 100),
    })) as unknown as ReplaceMovieRebatesBodyItemsItem[],
  };
}

export function toRebateItems(items: Record<string, unknown>[]): ReplaceMovieRebatesBodyItemsItem[] {
  return items.map((i) => ({
    stateId: i.stateId as number,
    benefitType: i.benefitType as ReplaceMovieRebatesBodyItemsItem['benefitType'],
    rebateBp: percentToBp(i.rebateBp),
    fromDate: String(i.fromDate),
    toDate: i.toDate ? String(i.toDate) : null,
    notificationRef: i.notificationRef ? String(i.notificationRef) : null,
    remarks: i.remarks ? String(i.remarks) : null,
  }));
}
