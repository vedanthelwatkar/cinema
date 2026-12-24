import { useState } from 'react';
import { expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MoneyInput } from './MoneyInput';
import { formatMoney, paiseToText, toPaise } from './money';

test('paise are shown as rupees with Indian grouping', () => {
  expect(formatMoney(10501)).toBe('₹105.01');
  expect(formatMoney(-5)).toBe('-₹0.05');
  expect(formatMoney(0)).toBe('₹0.00');
  expect(formatMoney(null)).toBe('');
  // A90: lakh, crore
  expect(formatMoney(12345678901)).toBe('₹12,34,56,789.01');
  expect(formatMoney(-150000)).toBe('-₹1,500.00');
});

test('typed rupees become exact paise, digit by digit', () => {
  expect(toPaise('105.01')).toBe(10501);
  expect(toPaise('105.1')).toBe(10510);
  expect(toPaise('105')).toBe(10500);
  // 90071992547409.91 * 100 as a fraction is a paisa off
  expect(toPaise('90071992547409.91')).toBe(9007199254740991);
  for (const none of ['', null, undefined, 'abc', '1.234']) expect(toPaise(none)).toBeNull();
  for (const p of [0, 1, 99, 100, 10501, 9007199254740991]) expect(toPaise(paiseToText(p))).toBe(p);
});

test('the money box holds paise and keeps what is being typed', async () => {
  const seen: (number | null)[] = [];
  function Host() {
    const [v, setV] = useState<number | null>(10500);
    return (
      <MoneyInput
        aria-label="Price"
        value={v}
        onChange={(x) => {
          seen.push(x);
          setV(x);
        }}
      />
    );
  }
  render(<Host />);
  const box = screen.getByLabelText('Price');
  expect(box).toHaveValue('105.00');
  await userEvent.clear(box);
  expect(seen.at(-1)).toBeNull();
  await userEvent.type(box, '117.99');
  expect(box).toHaveValue('117.99');
  expect(seen.at(-1)).toBe(11799);
  await userEvent.type(box, '5');
  expect(seen.at(-1)).toBe(11799);
  await userEvent.tab();
  expect(box).toHaveValue('117.99');
});
