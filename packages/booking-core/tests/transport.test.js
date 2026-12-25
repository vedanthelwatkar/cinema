'use strict';
const { createLookup } = require('../src/payments/transport');

const FIRST = [
  { address: '192.0.2.1', family: 4 },
  { address: '192.0.2.2', family: 4 },
];
const SECOND = [{ address: '192.0.2.9', family: 4 }];
const failed = Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });

let now;
let server;
let lookup;
beforeEach(() => {
  now = 1000;
  server = jest.fn((_, __, done) => done(null, FIRST));
  lookup = createLookup({ lookup: server, now: () => now });
});
const ask = (options = { all: true }) =>
  new Promise((resolve, reject) => {
    lookup('gateway.example', options, (err, address, family) =>
      err ? reject(err) : resolve(family ? { address, family } : address),
    );
  });

test('asked once in 30 seconds, and answers with one address or all', async () => {
  expect(await ask()).toEqual(FIRST);
  expect(await ask({})).toEqual(FIRST[0]);
  expect(server).toHaveBeenCalledTimes(1);
  now += 30 * 1000;
  server.mockImplementation((_, __, done) => done(null, SECOND));
  expect(await ask()).toEqual(SECOND);
});

test('the name server fails: the last address for 10 minutes, then the error', async () => {
  await ask();
  server.mockImplementation((_, __, done) => done(failed));
  now += 9 * 60 * 1000;
  expect(await ask()).toEqual(FIRST);
  now += 60 * 1000;
  await expect(ask()).rejects.toBe(failed);
});

test('a name that was never found has no address to fall back on', async () => {
  server.mockImplementation((_, __, done) => done(failed));
  await expect(ask()).rejects.toBe(failed);
  server.mockImplementation((_, __, done) => done(null, []));
  await expect(ask()).rejects.toThrow('No address');
});
