'use strict';
const { createTickets, newBookingCode } = require('../src/ticket');

const KEY = 'ab'.repeat(32);
const NEXT = 'cd'.repeat(32);
const tickets = createTickets({ CREDENTIALS_ENCRYPTION_KEY: KEY });

test('a code has ten letters that can’t be misread, and isn’t made twice', () => {
  const codes = Array.from({ length: 500 }, newBookingCode);
  for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
  expect(new Set(codes).size).toBe(500);
});

test('a scanned ticket gives its code back, for its own company only', () => {
  const qr = tickets.qrOf(1, '7K2M9QX4TB');
  expect(qr).toMatch(/^7K2M9QX4TB\.[0-9A-F]{20}$/);
  expect(tickets.readQr(1, qr)).toBe('7K2M9QX4TB');
  expect(tickets.readQr(2, qr)).toBeNull();
});

test('made-up, changed and broken texts give nothing', () => {
  const qr = tickets.qrOf(1, '7K2M9QX4TB');
  const wrong = [
    `7K2M9QX4TC${qr.slice(10)}`,
    `7K2M9QX4TB.${'0'.repeat(20)}`,
    qr.slice(0, -2),
    `${qr}\n`,
    '7K2M9QX4TB',
    '',
    null,
    undefined,
  ];
  for (const text of wrong) expect(tickets.readQr(1, text)).toBeNull();
});

test('after a change of the key the old tickets still open, with a key that is gone they don’t', () => {
  const old = tickets.qrOf(1, '7K2M9QX4TB');
  const changed = createTickets({
    CREDENTIALS_ENCRYPTION_KEY: NEXT,
    CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST: [KEY],
  });
  expect(changed.readQr(1, old)).toBe('7K2M9QX4TB');
  expect(changed.qrOf(1, '7K2M9QX4TB')).not.toBe(old);
  expect(createTickets({ CREDENTIALS_ENCRYPTION_KEY: NEXT }).readQr(1, old)).toBeNull();
  expect(createTickets({}).readQr(1, old)).toBeNull(); // development without a key
});
