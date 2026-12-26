// How a voucher's rules read on the list and on its page. Display only: the server works out every discount.
import type { Voucher } from '../api/generated/backoffice';
import { formatMoney } from '../lib/money';
import { percent } from '../tax/inputs';

export function discountText(
  v: Pick<Voucher, 'discountType' | 'valuePaise' | 'percentBps' | 'maxDiscountPaise'>,
) {
  if (v.discountType === 'FLAT') return `${formatMoney(v.valuePaise ?? 0)} off`;
  const upTo = v.maxDiscountPaise === null ? '' : `, at most ${formatMoney(v.maxDiscountPaise)}`;
  return `${percent(v.percentBps)} off${upTo}`;
}

/** Whether its codes work right now, as far as switch and dates go. */
export function voucherState(
  v: Pick<Voucher, 'isActive' | 'validFromUtc' | 'validToUtc'>,
  now = Date.now(),
): { text: string; color?: string } {
  if (!v.isActive) return { text: 'Inactive' };
  if (now >= Date.parse(v.validToUtc)) return { text: 'Ended' };
  if (now < Date.parse(v.validFromUtc)) return { text: 'Not started', color: 'orange' };
  return { text: 'Running', color: 'green' };
}
