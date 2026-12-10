'use strict';
const { createLoginThrottle, FREE_FAILURES } = require('../src/auth/loginThrottle');

describe('login throttle per (account, IP) (A2.2, A9)', () => {
  let t;
  let clock;
  beforeEach(() => {
    clock = 1_000_000;
    t = createLoginThrottle({ now: () => clock, maxKeys: 3 });
  });

  test('free failures, then a doubling delay; other IPs and accounts are unaffected', () => {
    const k = t.keyOf('Admin@A.test', '1.1.1.1');
    expect(k).toBe(t.keyOf('admin@a.test', '1.1.1.1'));
    for (let i = 0; i < FREE_FAILURES; i += 1) {
      expect(t.check(k).allowed).toBe(true);
      t.fail(k);
    }
    expect(t.check(k)).toEqual({ allowed: false, retryAfterMs: 1000 });
    expect(t.check(t.keyOf('admin@a.test', '2.2.2.2')).allowed).toBe(true);
    clock += 1000;
    expect(t.check(k).allowed).toBe(true);
    t.fail(k);
    expect(t.check(k).retryAfterMs).toBe(2000);
    t.succeed(k);
    expect(t.check(k).allowed).toBe(true);
  });

  test('memory is bounded', () => {
    for (const ip of ['a', 'b', 'c', 'd', 'e']) t.fail(t.keyOf('x@y.z', ip));
    expect(t.size()).toBe(3);
  });

  test('a quiet window forgets the failures', () => {
    const k = t.keyOf('x@y.z', 'a');
    for (let i = 0; i < FREE_FAILURES + 2; i += 1) t.fail(k);
    clock += 31 * 60 * 1000;
    expect(t.check(k).allowed).toBe(true);
    t.fail(k);
    expect(t.check(k).allowed).toBe(true); // counting from 1 again
  });

  test('IPv6 addresses in one /56 share a key; another /56 and IPv4 do not (adversarial review)', () => {
    const k = (ip) => t.keyOf('x@y.z', ip);
    expect(k('2001:db8:aa:bb01::1')).toBe(k('2001:db8:aa:bbff:1234::9'));
    expect(k('2001:db8:aa:cc00::1')).not.toBe(k('2001:db8:aa:bb01::1'));
    expect(k('1.1.1.1')).not.toBe(k('1.1.1.2'));
  });
});
