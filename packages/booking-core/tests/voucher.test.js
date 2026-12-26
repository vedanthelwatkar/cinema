'use strict';
// What a voucher takes off. Who may use one, and how often: voucher.int.test.js.
const { discountOf } = require('../src/voucher');

const flat = (ValuePaise) => ({ DiscountType: 'FLAT', ValuePaise });
const percent = (PercentBps, MaxDiscountPaise = null) => ({
  DiscountType: 'PERCENT',
  PercentBps,
  MaxDiscountPaise,
});

test.each([
  ['a fixed amount', flat('5000'), 35000, 35000, 5000],
  ['more than the price: the rest is lost', flat('50000'), 35000, 35000, 35000],
  ['only the seats it is for', flat('50000'), 20000, 35000, 20000],
  ['a percentage', percent(1000), 35000, 35000, 3500],
  ['rounded down to the paisa', percent(3333), 101, 10000, 33],
  ['with a limit', percent(5000, '6000'), 35000, 35000, 6000],
  ['a limit that is not reached', percent(1000, '6000'), 35000, 35000, 3500],
  ['everything', percent(10000), 35000, 35000, 35000],
  ['less than a rupee left: the gateway takes one rupee', flat('34950'), 35000, 35000, 34900],
  ['exactly a rupee left', flat('34900'), 35000, 35000, 34900],
  ['a price below a rupee that would not be free', flat('10'), 50, 50, 0],
])('%s', (_, rule, eligiblePaise, totalPaise, expected) => {
  expect(discountOf(rule, { eligiblePaise, totalPaise })).toBe(expected);
});

test('never more than the seats it is for, never below zero, and nothing or a rupee is left', () => {
  for (let i = 0; i < 5000; i += 1) {
    const totalPaise = 1 + Math.floor(Math.random() * 40000);
    const eligiblePaise = 1 + Math.floor(Math.random() * totalPaise);
    const rule =
      i % 2
        ? flat(1 + Math.floor(Math.random() * 40000))
        : percent(1 + Math.floor(Math.random() * 10000), i % 4 ? 5000 : null);
    const discount = discountOf(rule, { eligiblePaise, totalPaise });
    const left = totalPaise - discount;
    expect(Number.isInteger(discount) && discount >= 0 && discount <= eligiblePaise).toBe(true);
    expect(left === 0 || left >= 100 || discount === 0).toBe(true);
  }
});
